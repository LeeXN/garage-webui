import {
  getBucketIndexStatus,
  querySearchIndex,
  writeDirtyMarker,
  isSearchIndexEnabled,
  getSearchIndexRootDir,
  type BucketIndexStatus,
  type IndexQueryResult,
} from "./search-index-core.mjs";
import { IndexScope } from "./search-auth";

export {
  isSearchIndexEnabled,
  getSearchIndexRootDir,
  type BucketIndexStatus,
  type IndexQueryResult,
};

export function getIndexStatusForScope(scope: IndexScope): BucketIndexStatus {
  return getBucketIndexStatus(scope);
}

export function markIndexDirtyForScope(scope: IndexScope, reason: string): { requestedAt: string; reason: string } {
  return writeDirtyMarker(scope, reason);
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

/**
 * Determines whether the persistent index can be used to answer a search query.
 * Only `ready` and `refreshing` states (with a valid active generation) may serve queries.
 * `stale`, `building`, `failed`, and `disabled` automatically fall back to live S3 scan.
 */
export function isIndexQueryable(status: BucketIndexStatus): boolean {
  return (
    status.enabled &&
    Boolean(status.activeGeneration) &&
    (status.state === "ready" || status.state === "refreshing")
  );
}
