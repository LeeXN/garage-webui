import {
  getBucketIndexStatus,
  writeDirtyMarker,
  isSearchIndexEnabled,
  getSearchIndexRootDir,
  createQueryWorkerPool,
  type BucketIndexStatus,
  type IndexQueryResult,
  type QueryWorkerPool,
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

// --- Persistent single-in-flight Worker Thread pool (serialized terminate + enqueue deadline) ---

const WORKER_GLOBAL_KEY = "__garageSearchIndexQueryPoolV3" as const;

function getPool(): QueryWorkerPool {
  const g = globalThis as unknown as Record<string, QueryWorkerPool | undefined>;
  if (!g[WORKER_GLOBAL_KEY]) {
    g[WORKER_GLOBAL_KEY] = createQueryWorkerPool({
      makeError: (message, status, code) => new SearchAuthError(message, status, code),
    });
  }
  return g[WORKER_GLOBAL_KEY]!;
}

/**
 * Executes SQLite FTS5 queries off the Next.js main event loop using a single-in-flight
 * persistent Worker Thread with a real bounded FIFO queue, enqueue-time absolute deadline,
 * immediate cancel of queued tasks, and serialized hard Worker termination + respawn on
 * query timeout/abort/crash. Never falls back to synchronous main-thread execution.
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
  const maxShortQueryScanRows = Math.max(
    1000,
    Number(process.env.SEARCH_INDEX_SHORT_QUERY_SCAN_ROWS || 50000)
  );
  const maxQueue = Math.max(2, Number(process.env.SEARCH_INDEX_MAX_QUEUED_QUERIES || 16));
  const queryTimeoutMs = Math.max(500, Number(process.env.SEARCH_INDEX_QUERY_TIMEOUT_MS || 5000));

  return getPool().enqueue(
    {
      scope: params.scope,
      query: params.query,
      prefix: params.prefix,
      limit: params.limit,
      generation: params.generation,
      lastId: params.lastId,
      rootDir: getSearchIndexRootDir(),
      maxShortQueryScanRows,
    },
    {
      signal: params.signal,
      timeoutMs: queryTimeoutMs,
      maxQueue,
    }
  );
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
