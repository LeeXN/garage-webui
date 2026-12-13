import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import {
  getBucketIndexStatus,
  querySearchIndex,
  writeDirtyMarker,
  isSearchIndexEnabled,
  getSearchIndexRootDir,
  type BucketIndexStatus,
  type IndexQueryResult,
} from "./search-index-core.mjs";
import { IndexScope, SearchAuthError } from "./search-auth";

export {
  isSearchIndexEnabled,
  getSearchIndexRootDir,
  type BucketIndexStatus,
  type IndexQueryResult,
};

export function getIndexStatusForScope(scope: IndexScope): BucketIndexStatus {
  return getBucketIndexStatus(scope);
}

export function markIndexDirtyForScope(
  scope: IndexScope,
  reason: string,
  options?: { force?: boolean; cooldownMs?: number }
): { requestedAt: string; reason: string; debounced: boolean } {
  return writeDirtyMarker(scope, reason, undefined, options);
}

export function searchIndexedObjects(params: {
  scope: IndexScope;
  query: string;
  prefix?: string;
  limit?: number;
  generation?: string;
  lastId?: number;
}): IndexQueryResult {
  const maxShortQueryScanRows = Math.max(
    1000,
    Number(process.env.SEARCH_INDEX_SHORT_QUERY_SCAN_ROWS || 50000)
  );
  return querySearchIndex({
    ...params,
    maxShortQueryScanRows,
  });
}

// --- Persistent long-lived Worker Thread for non-blocking SQLite queries ---

const WORKER_GLOBAL_KEY = "__garageSearchIndexQueryPool" as const;

const QUERY_WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require("node:worker_threads");
const { pathToFileURL } = require("node:url");
const corePromise = import(pathToFileURL(workerData.corePath).href);
parentPort.on("message", async (msg) => {
  const { id, options } = msg || {};
  try {
    const { querySearchIndex } = await corePromise;
    const result = querySearchIndex(options);
    parentPort.postMessage({ id, result });
  } catch (err) {
    parentPort.postMessage({
      id,
      result: {
        ok: false,
        reason: "INDEX_CORRUPT_OR_UNREADABLE",
        error: err && err.message ? err.message : String(err),
      },
    });
  }
});
`;

interface PendingQuery {
  resolve: (res: IndexQueryResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
}

interface QueryWorkerPool {
  worker: Worker | null;
  nextId: number;
  pending: Map<number, PendingQuery>;
}

function getPool(): QueryWorkerPool {
  const g = globalThis as unknown as Record<string, QueryWorkerPool | undefined>;
  if (!g[WORKER_GLOBAL_KEY]) {
    g[WORKER_GLOBAL_KEY] = {
      worker: null,
      nextId: 1,
      pending: new Map(),
    };
  }
  return g[WORKER_GLOBAL_KEY]!;
}

function resolveCoreModulePath(): string | null {
  const cwd = process.cwd();
  const segments = ["src", "lib", "search-index-core.mjs"];
  const candidates = [
    path.join(cwd, ...segments),
    path.join(cwd, "..", "..", ...segments),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function ensureWorker(pool: QueryWorkerPool): Worker | null {
  if (pool.worker) return pool.worker;
  const corePath = resolveCoreModulePath();
  if (!corePath) return null;

  const worker = new Worker(QUERY_WORKER_BOOTSTRAP, {
    eval: true,
    workerData: { corePath },
  });
  worker.unref();

  worker.on("message", (msg: { id: number; result: IndexQueryResult }) => {
    const entry = pool.pending.get(msg.id);
    if (!entry) return;
    pool.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    entry.resolve(msg.result);
  });

  const handleWorkerFailure = (errMsg: string) => {
    if (pool.worker === worker) {
      pool.worker = null;
    }
    for (const [id, entry] of pool.pending.entries()) {
      pool.pending.delete(id);
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.reject(new Error(errMsg));
    }
  };

  worker.on("error", (err) => handleWorkerFailure(`Search index worker error: ${err.message}`));
  worker.on("exit", (code) => {
    if (code !== 0) {
      handleWorkerFailure(`Search index worker exited with code ${code}`);
    } else if (pool.worker === worker) {
      pool.worker = null;
    }
  });

  pool.worker = worker;
  return worker;
}

/**
 * Executes SQLite FTS5 queries off the Next.js main event loop using a single
 * persistent Worker Thread with bounded queue capacity and timeout.
 */
export async function searchIndexedObjectsAsync(params: {
  scope: IndexScope;
  query: string;
  prefix?: string;
  limit?: number;
  generation?: string;
  lastId?: number;
  signal?: AbortSignal;
}): Promise<IndexQueryResult> {
  if (params.signal?.aborted) {
    throw new SearchAuthError("Request aborted", 499, "ABORTED");
  }

  const maxShortQueryScanRows = Math.max(
    1000,
    Number(process.env.SEARCH_INDEX_SHORT_QUERY_SCAN_ROWS || 50000)
  );
  const maxQueue = Math.max(2, Number(process.env.SEARCH_INDEX_MAX_QUEUED_QUERIES || 16));
  const queryTimeoutMs = Math.max(500, Number(process.env.SEARCH_INDEX_QUERY_TIMEOUT_MS || 5000));

  const pool = getPool();
  if (pool.pending.size >= maxQueue) {
    throw new SearchAuthError(
      "Search index query queue is busy; please retry shortly",
      429,
      "INDEX_QUEUE_FULL"
    );
  }

  const worker = ensureWorker(pool);
  const options = {
    scope: params.scope,
    query: params.query,
    prefix: params.prefix,
    limit: params.limit,
    generation: params.generation,
    lastId: params.lastId,
    rootDir: getSearchIndexRootDir(),
    maxShortQueryScanRows,
  };

  if (!worker) {
    return querySearchIndex(options);
  }

  const id = pool.nextId++;
  return new Promise<IndexQueryResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pool.pending.has(id)) return;
      pool.pending.delete(id);
      if (params.signal && onAbort) {
        params.signal.removeEventListener("abort", onAbort);
      }
      reject(new SearchAuthError("Search index query timed out", 504, "INDEX_QUERY_TIMEOUT"));
    }, queryTimeoutMs);

    const onAbort = () => {
      if (!pool.pending.has(id)) return;
      pool.pending.delete(id);
      clearTimeout(timer);
      reject(new SearchAuthError("Request aborted", 499, "ABORTED"));
    };

    if (params.signal) {
      params.signal.addEventListener("abort", onAbort, { once: true });
    }

    pool.pending.set(id, {
      resolve,
      reject,
      timer,
      onAbort,
      signal: params.signal,
    });

    worker.postMessage({ id, options });
  });
}

/**
 * Determines whether the persistent index can be used to answer a search query.
 * Only `ready` and `refreshing` (when NOT stale) may serve queries.
 */
export function isIndexQueryable(status: BucketIndexStatus): boolean {
  return (
    status.enabled &&
    !status.stale &&
    Boolean(status.activeGeneration) &&
    (status.state === "ready" || status.state === "refreshing")
  );
}
