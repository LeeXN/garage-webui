import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import {
  getBucketIndexStatus,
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
  options?: { force?: boolean }
): { requestedAt: string; latestAt: string; reason: string; force: boolean; coalesced: boolean } {
  return writeDirtyMarker(scope, reason, undefined, options);
}

// --- Persistent single-in-flight Worker Thread with true bounded queue & hard termination ---

const WORKER_GLOBAL_KEY = "__garageSearchIndexQueryPoolV2" as const;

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

interface QueryTaskOptions {
  scope: IndexScope;
  query: string;
  prefix?: string;
  limit?: number;
  generation?: string;
  lastId?: number;
  rootDir: string;
  maxShortQueryScanRows: number;
}

interface QueuedQuery {
  id: number;
  options: QueryTaskOptions;
  timeoutMs: number;
  resolve: (res: IndexQueryResult) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
}

interface QueryWorkerPool {
  worker: Worker | null;
  nextId: number;
  inFlight: QueuedQuery | null;
  queue: QueuedQuery[];
}

function getPool(): QueryWorkerPool {
  const g = globalThis as unknown as Record<string, QueryWorkerPool | undefined>;
  if (!g[WORKER_GLOBAL_KEY]) {
    g[WORKER_GLOBAL_KEY] = {
      worker: null,
      nextId: 1,
      inFlight: null,
      queue: [],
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

function cleanupTask(task: QueuedQuery): void {
  if (task.timer) {
    clearTimeout(task.timer);
    task.timer = null;
  }
  if (task.signal && task.onAbort) {
    task.signal.removeEventListener("abort", task.onAbort);
    task.onAbort = undefined;
  }
}

function killWorker(pool: QueryWorkerPool): void {
  const w = pool.worker;
  pool.worker = null;
  if (w) {
    w.removeAllListeners();
    void w.terminate().catch(() => {});
  }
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
    const active = pool.inFlight;
    if (!active || active.id !== msg.id) return;
    pool.inFlight = null;
    cleanupTask(active);
    if (!active.settled) {
      active.settled = true;
      active.resolve(msg.result);
    }
    dispatchNext(pool);
  });

  const handleWorkerCrash = (reason: string) => {
    if (pool.worker === worker) {
      pool.worker = null;
    }
    const active = pool.inFlight;
    if (active) {
      pool.inFlight = null;
      cleanupTask(active);
      if (!active.settled) {
        active.settled = true;
        active.resolve({ ok: false, reason: "INDEX_WORKER_UNAVAILABLE", error: reason });
      }
    }
    dispatchNext(pool);
  };

  worker.on("error", (err) => handleWorkerCrash(`Search index worker error: ${err.message}`));
  worker.on("exit", (code) => {
    if (code !== 0) {
      handleWorkerCrash(`Search index worker exited with code ${code}`);
    } else if (pool.worker === worker) {
      pool.worker = null;
    }
  });

  pool.worker = worker;
  return worker;
}

function dispatchNext(pool: QueryWorkerPool): void {
  if (pool.inFlight) return;

  while (pool.queue.length > 0) {
    const next = pool.queue.shift()!;
    if (next.settled) continue;

    if (next.signal?.aborted) {
      cleanupTask(next);
      next.settled = true;
      next.reject(new SearchAuthError("Request aborted", 499, "ABORTED"));
      continue;
    }

    const worker = ensureWorker(pool);
    if (!worker) {
      // Never fall back to synchronous main-thread SQLite execution; report unavailable so caller degrades to scan
      cleanupTask(next);
      next.settled = true;
      next.resolve({ ok: false, reason: "INDEX_WORKER_UNAVAILABLE" });
      continue;
    }

    pool.inFlight = next;
    next.timer = setTimeout(() => {
      if (pool.inFlight !== next || next.settled) return;
      pool.inFlight = null;
      cleanupTask(next);
      next.settled = true;
      // Terminate hung worker so timed-out SQL query does NOT continue consuming CPU/queue
      killWorker(pool);
      next.reject(new SearchAuthError("Search index query timed out", 504, "INDEX_QUERY_TIMEOUT"));
      dispatchNext(pool);
    }, next.timeoutMs);

    worker.postMessage({ id: next.id, options: next.options });
    return;
  }
}

/**
 * Executes SQLite FTS5 queries off the Next.js main event loop using a single-in-flight
 * persistent Worker Thread with a real bounded FIFO queue, immediate cancel of queued tasks,
 * and hard Worker termination + respawn on query timeout.
 * Never falls back to synchronous main-thread execution.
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
  const totalActive = pool.queue.length + (pool.inFlight ? 1 : 0);
  if (totalActive >= maxQueue) {
    throw new SearchAuthError(
      "Search index query queue is busy; please retry shortly",
      429,
      "INDEX_QUEUE_FULL"
    );
  }

  const options: QueryTaskOptions = {
    scope: params.scope,
    query: params.query,
    prefix: params.prefix,
    limit: params.limit,
    generation: params.generation,
    lastId: params.lastId,
    rootDir: getSearchIndexRootDir(),
    maxShortQueryScanRows,
  };

  return new Promise<IndexQueryResult>((resolve, reject) => {
    const task: QueuedQuery = {
      id: pool.nextId++,
      options,
      timeoutMs: queryTimeoutMs,
      resolve,
      reject,
      signal: params.signal,
      timer: null,
      settled: false,
    };

    const onAbort = () => {
      if (task.settled) return;
      task.settled = true;
      cleanupTask(task);

      const qIdx = pool.queue.indexOf(task);
      if (qIdx !== -1) {
        // Queued task cancelled before dispatch: remove immediately so Worker never executes it
        pool.queue.splice(qIdx, 1);
      } else if (pool.inFlight === task) {
        // Active task cancelled: terminate Worker so it immediately stops executing stale SQL
        pool.inFlight = null;
        killWorker(pool);
        dispatchNext(pool);
      }

      reject(new SearchAuthError("Request aborted", 499, "ABORTED"));
    };

    if (params.signal) {
      task.onAbort = onAbort;
      params.signal.addEventListener("abort", onAbort, { once: true });
    }

    pool.queue.push(task);
    dispatchNext(pool);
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
