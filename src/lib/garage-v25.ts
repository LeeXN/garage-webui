import type {
  Bucket,
  BucketInfo,
  ConnectionParameters,
  KeyInfo,
} from "@/hooks/use-garage";

function parseGarageSemver(version?: string | null): {
  major: number;
  minor: number;
  patch: number;
} | null {
  if (!version) return null;
  const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/**
 * Matches Garage v2.5.x – v2.x and v3.x Admin API v2 line (`ListBucketsInfo`, `ListKeysInfo`,
 * `offset`/`limit` list pagination, `NodeResp.resyncQueueLen`, `connectionParameters`).
 */
export function isGarageV25Line(version?: string | null): boolean {
  const parsed = parseGarageSemver(version);
  if (!parsed) return false;
  return (parsed.major === 3 && parsed.minor === 0) || (parsed.major === 2 && parsed.minor >= 5);
}

/**
 * Matches Garage v2.1.x – v2.4.x where `/v2/ListBucketsInfo` and `/v2/ListKeysInfo`
 * do not exist and legacy list endpoints must be used.
 */
export function isGaragePreV25(version?: string | null): boolean {
  const parsed = parseGarageSemver(version);
  if (!parsed) return false;
  return parsed.major === 2 && parsed.minor < 5;
}

/**
 * Strictly detects an unsupported/missing endpoint HTTP error:
 * - HTTP 404, 405, or 501
 * - OR HTTP 400 with Garage's `"Unknown API endpoint"` message (Garage v2.1–v2.4)
 *
 * Never matches 5xx/403/timeout responses regardless of message text so transient failures
 * cannot accidentally trigger a legacy N+1 fallback storm.
 */
export function isEndpointNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: number; message?: string };
  if (e.status === 404 || e.status === 405 || e.status === 501) {
    return true;
  }
  if (
    e.status === 400 &&
    typeof e.message === "string" &&
    /unknown(?:\s+api)?\s+endpoint/i.test(e.message)
  ) {
    return true;
  }
  return false;
}

export function buildPaginatedListUrl(
  basePath: string,
  params: { offset?: string | null; limit?: number | null }
): string {
  const qs = new URLSearchParams();
  if (params.offset) {
    qs.set("offset", params.offset);
  }
  if (typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit > 0) {
    qs.set("limit", String(Math.floor(params.limit)));
  }
  const query = qs.toString();
  return query ? `${basePath}?${query}` : basePath;
}

export interface KeysetPageResult<T> {
  items: T[];
  hasMore: boolean;
  nextOffset: string | null;
}

/**
 * Slices a page returned by Garage v2.5+ list endpoints where `offset` is INCLUSIVE
 * ("ID of the first item to return") and callers request `limit = pageSize + 1`.
 * When `rawItems.length > pageSize`, item at index `pageSize` becomes `nextOffset`
 * so the next page begins cleanly with zero duplicates and zero skipped items.
 */
export function sliceInclusiveKeysetPage<T>(
  rawItems: T[],
  pageSize: number,
  getId: (item: T) => string
): KeysetPageResult<T> {
  const safePageSize = Math.max(1, Math.floor(pageSize));
  if (rawItems.length > safePageSize) {
    return {
      items: rawItems.slice(0, safePageSize),
      hasMore: true,
      nextOffset: getId(rawItems[safePageSize]),
    };
  }
  return {
    items: rawItems,
    hasMore: false,
    nextOffset: null,
  };
}

/**
 * Slices a full sorted legacy array using the exact same inclusive-offset keyset contract
 * as Garage v2.5+ server-side pagination, keeping UI pagination identical across versions.
 */
export function sliceLegacyKeysetPage<T>(
  allItems: T[],
  offset: string | null | undefined,
  pageSize: number,
  getId: (item: T) => string
): KeysetPageResult<T> {
  // Use strict code-point ordering (matching `>=` and Garage's binary key ordering),
  // never localeCompare which is case-insensitive / locale-dependent.
  const sorted = [...allItems].sort((a, b) => {
    const idA = getId(a);
    const idB = getId(b);
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
  const startIdx = offset
    ? sorted.findIndex((item) => getId(item) >= offset)
    : 0;
  if (startIdx === -1) {
    return { items: [], hasMore: false, nextOffset: null };
  }
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const window = sorted.slice(startIdx, startIdx + safePageSize + 1);
  return sliceInclusiveKeysetPage(window, safePageSize, getId);
}

/**
 * Normalizes a bucket entry while strictly distinguishing known zero stats (`0`)
 * from unknown/unavailable stats (`null`) so failures never display as empty buckets.
 */
export function normalizeBucketInfoEntry(raw: Partial<BucketInfo> & { id: string }): Bucket {
  return {
    id: String(raw.id),
    globalAliases: Array.isArray(raw.globalAliases) ? raw.globalAliases : [],
    localAliases: Array.isArray(raw.localAliases) ? raw.localAliases : [],
    objects: typeof raw.objects === "number" ? raw.objects : null,
    bytes: typeof raw.bytes === "number" ? raw.bytes : null,
    quotas: raw.quotas !== undefined ? raw.quotas : null,
    websiteAccess:
      typeof raw.websiteAccess === "boolean" ||
      (typeof raw.websiteAccess === "object" && raw.websiteAccess !== null)
        ? raw.websiteAccess
        : undefined,
    created: typeof raw.created === "string" ? raw.created : undefined,
  };
}

export interface RawListKeyEntry {
  id?: string;
  accessKeyId?: string;
  name?: string | null;
  created?: string | null;
  expiration?: string | null;
  expired?: boolean;
  permissions?: { createBucket?: boolean } | null;
  buckets?: Array<{
    id: string;
    globalAliases?: string[];
    localAliases?: string[];
    permissions?: { read?: boolean; write?: boolean; owner?: boolean };
  }>;
}

/**
 * Normalizes both Garage v2.5+ `ListKeysInfo` (`GetKeyInfoResponse` with `accessKeyId`,
 * `permissions`, `buckets`, `expiration`, `expired`) and legacy `ListKeys` (`id`, `name`).
 * Deliberately strips any `secretAccessKey` field if ever present.
 */
export function normalizeKeyInfoEntry(raw: RawListKeyEntry): KeyInfo {
  const id = String(raw.accessKeyId || raw.id || "");
  const buckets = Array.isArray(raw.buckets) ? raw.buckets : undefined;
  const activeBucketCount = buckets
    ? buckets.filter(
        (b) => Boolean(b.permissions?.read || b.permissions?.write || b.permissions?.owner)
      ).length
    : undefined;
  return {
    id,
    accessKeyId: id,
    name: raw.name ?? "",
    created: raw.created ?? null,
    expiration: raw.expiration ?? null,
    expired: typeof raw.expired === "boolean" ? raw.expired : undefined,
    permissions: raw.permissions
      ? { createBucket: Boolean(raw.permissions.createBucket) }
      : undefined,
    bucketsCount: activeBucketCount,
    totalLinkedBucketsCount: buckets ? buckets.length : undefined,
  };
}

export interface PaginatedFetchResult<T> extends KeysetPageResult<T> {
  source: "v2.5-bulk" | "legacy-fallback";
  totalCount?: number;
}

function assertArrayResponse<T>(raw: unknown, endpointLabel: string): T[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Unexpected response format from ${endpointLabel}: expected an array`);
  }
  return raw as T[];
}

/**
 * Fetches one page of buckets with stats:
 * - On confirmed Garage v2.5+: uses a single `GET /v2/ListBucketsInfo?limit=pageSize+1(&offset=...)`.
 *   NEVER falls back to an N+1 storm on 5xx/network errors.
 * - On confirmed Garage v2.1–v2.4 (or unknown version returning 404/405/501 or Garage 400 Unknown API endpoint):
 *   uses legacy `ListBuckets`, slices the requested page FIRST, and fetches `GetBucketInfo` ONLY for the
 *   current page's items. Individual `GetBucketInfo` failures keep `objects: null, bytes: null, quotas: null`.
 */
export async function fetchBucketsPage(params: {
  selfNodeVersion?: string | null;
  offset?: string | null;
  pageSize: number;
  fetchJson: <T>(path: string) => Promise<T>;
}): Promise<PaginatedFetchResult<Bucket>> {
  const pageSize = Math.max(1, Math.min(200, Math.floor(params.pageSize)));
  const isV25 = isGarageV25Line(params.selfNodeVersion);
  const isPreV25 = isGaragePreV25(params.selfNodeVersion);

  const tryBulk = async (): Promise<PaginatedFetchResult<Bucket>> => {
    const url = buildPaginatedListUrl("/v2/ListBucketsInfo", {
      offset: params.offset,
      limit: pageSize + 1,
    });
    const raw = await params.fetchJson<unknown>(url);
    const arr = assertArrayResponse<Partial<BucketInfo> & { id: string }>(raw, "/v2/ListBucketsInfo");
    const normalized = arr.map(normalizeBucketInfoEntry);
    const page = sliceInclusiveKeysetPage(normalized, pageSize, (b) => b.id);
    return { ...page, source: "v2.5-bulk" };
  };

  if (isV25) {
    return tryBulk();
  }

  if (!isPreV25) {
    try {
      return await tryBulk();
    } catch (err) {
      if (!isEndpointNotFoundError(err)) {
        throw err;
      }
    }
  }

  const rawBasic = await params.fetchJson<unknown>("/v2/ListBuckets");
  const list = assertArrayResponse<Bucket>(rawBasic, "/v2/ListBuckets");
  const pageSlice = sliceLegacyKeysetPage(list, params.offset, pageSize, (b) => b.id);

  const enriched: Bucket[] = [];
  const chunkSize = 5;
  for (let i = 0; i < pageSlice.items.length; i += chunkSize) {
    const chunk = pageSlice.items.slice(i, i + chunkSize);
    const chunkRes = await Promise.all(
      chunk.map(async (b) => {
        try {
          const info = await params.fetchJson<BucketInfo>(
            `/v2/GetBucketInfo?id=${encodeURIComponent(b.id)}`
          );
          return normalizeBucketInfoEntry({ ...b, ...info });
        } catch {
          // Leave objects/bytes/quotas as null on failure so UI displays "—" instead of misleading 0
          return normalizeBucketInfoEntry({
            id: b.id,
            globalAliases: b.globalAliases,
            localAliases: b.localAliases,
            objects: undefined,
            bytes: undefined,
            quotas: undefined,
          });
        }
      })
    );
    enriched.push(...chunkRes);
  }

  return {
    items: enriched,
    hasMore: pageSlice.hasMore,
    nextOffset: pageSlice.nextOffset,
    source: "legacy-fallback",
    totalCount: list.length,
  };
}

/**
 * Fetches one page of access keys:
 * - On confirmed Garage v2.5+: uses a single `GET /v2/ListKeysInfo?limit=pageSize+1(&offset=...)`.
 * - On confirmed Garage v2.1–v2.4 (or unknown version returning missing-endpoint error): uses legacy
 *   `GET /v2/ListKeys` with client-side inclusive keyset slicing.
 */
export async function fetchKeysPage(params: {
  selfNodeVersion?: string | null;
  offset?: string | null;
  pageSize: number;
  fetchJson: <T>(path: string) => Promise<T>;
}): Promise<PaginatedFetchResult<KeyInfo>> {
  const pageSize = Math.max(1, Math.min(200, Math.floor(params.pageSize)));
  const isV25 = isGarageV25Line(params.selfNodeVersion);
  const isPreV25 = isGaragePreV25(params.selfNodeVersion);

  const tryBulk = async (): Promise<PaginatedFetchResult<KeyInfo>> => {
    const url = buildPaginatedListUrl("/v2/ListKeysInfo", {
      offset: params.offset,
      limit: pageSize + 1,
    });
    const raw = await params.fetchJson<unknown>(url);
    const arr = assertArrayResponse<RawListKeyEntry>(raw, "/v2/ListKeysInfo");
    const normalized = arr.map(normalizeKeyInfoEntry);
    const page = sliceInclusiveKeysetPage(normalized, pageSize, (k) => k.id);
    return { ...page, source: "v2.5-bulk" };
  };

  if (isV25) {
    return tryBulk();
  }

  if (!isPreV25) {
    try {
      return await tryBulk();
    } catch (err) {
      if (!isEndpointNotFoundError(err)) {
        throw err;
      }
    }
  }

  const rawKeys = await params.fetchJson<unknown>("/v2/ListKeys");
  const arr = assertArrayResponse<RawListKeyEntry>(rawKeys, "/v2/ListKeys");
  const normalized = arr.map(normalizeKeyInfoEntry);
  const pageSlice = sliceLegacyKeysetPage(normalized, params.offset, pageSize, (k) => k.id);

  return {
    items: pageSlice.items,
    hasMore: pageSlice.hasMore,
    nextOffset: pageSlice.nextOffset,
    source: "legacy-fallback",
    totalCount: normalized.length,
  };
}

export interface S3BucketStatsEntry {
  objects: number;
  bytes: number;
  quotas: { maxSize: number | null; maxObjects: number | null };
}

export function isSameEndpointOrigin(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  try {
    return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Enriches a list of S3-authorized bucket names with Garage Admin API usage stats:
 * - Only runs when `internalEndpoint` matches the server's primary `primaryS3Endpoint` origin
 *   (preventing cross-cluster Admin enrichment when `ALLOWED_S3_ENDPOINTS` includes other clusters).
 * - Uses `GetKeyInfo` to resolve ONLY the authenticated key's authorized physical bucket IDs
 *   (excluding Garage #1498 zero-permission entries, with localAlias precedence over globalAlias).
 * - Deduplicates physical bucket IDs and queries `GetBucketInfo` directly without ever blind-scanning
 *   the global cluster bucket list (accurate even for 30 sparse buckets in a 5,000-bucket cluster,
 *   and with no arbitrary 100-bucket hard cap).
 * - Enforces a single unified request-wide `budgetMs` deadline combined with `signal` so per-bucket
 *   timeouts can never accumulate into long hangs. Un-enriched or failed buckets are omitted from
 *   `statsByName` so callers keep `objects: null, bytes: null, quotas: null` rather than fake zeros.
 */
export async function enrichS3BucketStats(params: {
  bucketNames: string[];
  accessKeyId: string;
  internalEndpoint: string;
  primaryS3Endpoint?: string | null;
  adminBaseUrl: string;
  adminToken?: string | null;
  budgetMs?: number;
  chunkSize?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<{
  statsByName: Record<string, S3BucketStatsEntry>;
  complete: boolean;
  skippedCrossCluster?: boolean;
}> {
  const statsByName: Record<string, S3BucketStatsEntry> = {};
  if (!params.adminToken || params.bucketNames.length === 0) {
    return { statsByName, complete: params.bucketNames.length === 0 };
  }

  // Only enrich from the server's Garage Admin API when targeting the primary S3 cluster endpoint
  const expectedPrimary = params.primaryS3Endpoint || "http://localhost:3900";
  if (!isSameEndpointOrigin(params.internalEndpoint, expectedPrimary)) {
    return { statsByName, complete: false, skippedCrossCluster: true };
  }

  const doFetch = params.fetchImpl || fetch;
  const budgetMs = Math.max(200, params.budgetMs ?? 5000);
  const deadline = Date.now() + budgetMs;
  const garageEndpoint = params.adminBaseUrl.replace(/\/+$/, "");

  const makeSignal = (): AbortSignal | null => {
    if (params.signal?.aborted) return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const timeoutSig = AbortSignal.timeout(remaining);
    return params.signal ? AbortSignal.any([params.signal, timeoutSig]) : timeoutSig;
  };

  const keySignal = makeSignal();
  if (!keySignal) {
    return { statsByName, complete: false };
  }

  const aliasToId = new Map<string, string>();
  try {
    const keyRes = await doFetch(
      `${garageEndpoint}/v2/GetKeyInfo?id=${encodeURIComponent(params.accessKeyId)}`,
      {
        headers: { Authorization: `Bearer ${params.adminToken}` },
        redirect: "manual",
        signal: keySignal,
      }
    );
    if (!keyRes.ok) {
      return { statsByName, complete: false };
    }
    const keyData = (await keyRes.json()) as {
      buckets?: Array<{
        id: string;
        globalAliases?: string[];
        localAliases?: string[];
        permissions?: { read?: boolean; write?: boolean; owner?: boolean };
      }>;
    };
    const keyBuckets = Array.isArray(keyData?.buckets) ? keyData.buckets : [];
    const authorizedKeyBuckets = keyBuckets.filter(
      (kb) =>
        Boolean(kb?.id) &&
        Boolean(kb.permissions?.read || kb.permissions?.write || kb.permissions?.owner)
    );
    for (const kb of authorizedKeyBuckets) {
      aliasToId.set(kb.id, kb.id);
      kb.globalAliases?.forEach((a) => {
        if (!aliasToId.has(a)) aliasToId.set(a, kb.id);
      });
    }
    for (const kb of authorizedKeyBuckets) {
      kb.localAliases?.forEach((a) => aliasToId.set(a, kb.id));
    }
  } catch {
    return { statsByName, complete: false };
  }

  const uniqueIds = Array.from(
    new Set(
      params.bucketNames
        .map((name) => aliasToId.get(name))
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    )
  );

  const statsById = new Map<string, S3BucketStatsEntry>();
  const chunkSize = Math.max(1, Math.min(10, params.chunkSize ?? 5));
  let budgetExhausted = false;

  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    if (params.signal?.aborted || Date.now() >= deadline) {
      budgetExhausted = true;
      break;
    }
    const chunk = uniqueIds.slice(i, i + chunkSize);
    await Promise.all(
      chunk.map(async (id) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const reqSig = makeSignal();
          if (!reqSig) {
            budgetExhausted = true;
            return;
          }
          try {
            const infoRes = await doFetch(
              `${garageEndpoint}/v2/GetBucketInfo?id=${encodeURIComponent(id)}`,
              {
                headers: { Authorization: `Bearer ${params.adminToken}` },
                redirect: "manual",
                signal: reqSig,
              }
            );
            if (infoRes.ok) {
              const info = (await infoRes.json()) as {
                objects?: number;
                bytes?: number;
                quotas?: { maxSize: number | null; maxObjects: number | null };
              };
              if (typeof info.objects === "number" && typeof info.bytes === "number") {
                statsById.set(id, {
                  objects: info.objects,
                  bytes: info.bytes,
                  quotas: info.quotas ?? { maxSize: null, maxObjects: null },
                });
              }
            }
            return;
          } catch {
            if (attempt === 0 && !params.signal?.aborted && deadline - Date.now() > 150) {
              await new Promise((r) => setTimeout(r, 50));
            } else {
              return;
            }
          }
        }
      })
    );
  }

  for (const name of params.bucketNames) {
    const id = aliasToId.get(name);
    const stats = id ? statsById.get(id) : undefined;
    if (stats) {
      statsByName[name] = stats;
    }
  }

  const complete =
    !budgetExhausted &&
    uniqueIds.length > 0 &&
    statsById.size === uniqueIds.length;

  return { statsByName, complete };
}

export interface S3PageEnrichState {
  isEnriching: boolean;
  retryableNames: string[];
}

/**
 * Pure request-lifecycle controller for S3 per-page stats enrichment:
 * - Tracks an active request token so stale/aborted requests never corrupt loading state.
 * - On abort (e.g. rapid page switch), releases all pending bucket names AND clears loading state.
 * - On partial completion (e.g. 30/100 returned within budget) or failure, keeps only unresolved
 *   names in the current page-visit's retryable set (preventing infinite auto-retry loops on the
 *   same page while allowing immediate recovery on page revisit or explicit retry).
 */
export function createS3PageEnrichController() {
  let activeRequestId = 0;
  let activeAbort: AbortController | null = null;
  let activePageKey = "";
  const pageDeferredNames = new Set<string>();

  return {
    /**
     * Resets per-page deferred/failed markers (call on page change, pageSize change, or manual retry).
     */
    resetPageVisit(pageKey: string) {
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      activeRequestId += 1;
      activePageKey = pageKey;
      pageDeferredNames.clear();
    },

    /**
     * Clears deferred markers for the current page so unresolved buckets can be retried immediately.
     */
    clearDeferredForRetry() {
      pageDeferredNames.clear();
    },

    getDeferredCount(): number {
      return pageDeferredNames.size;
    },

    /**
     * Computes which visible buckets on the current page still need enrichment.
     */
    selectMissingNames(visibleBuckets: Array<{ id: string; objects: number | null }>): string[] {
      return visibleBuckets
        .filter((b) => b.objects === null && b.id && !pageDeferredNames.has(b.id))
        .map((b) => b.id);
    },

    /**
     * Executes an enrichment request for the visible page, handling abort, partial results,
     * and loading state transitions safely.
     */
    async runPageEnrichment(params: {
      pageKey: string;
      visibleBuckets: Array<{ id: string; objects: number | null }>;
      fetchStats: (
        bucketNames: string[],
        signal: AbortSignal
      ) => Promise<Record<string, S3BucketStatsEntry> | null>;
      onStateChange: (state: S3PageEnrichState) => void;
      onStatsResolved: (statsByName: Record<string, S3BucketStatsEntry>) => void;
    }): Promise<{ status: "noop" | "aborted" | "completed" | "failed"; resolvedCount: number; remainingCount: number }> {
      if (params.pageKey !== activePageKey) {
        this.resetPageVisit(params.pageKey);
      }

      const missingNames = this.selectMissingNames(params.visibleBuckets);
      if (missingNames.length === 0) {
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
        }
        activeRequestId += 1;
        params.onStateChange({
          isEnriching: false,
          retryableNames: Array.from(pageDeferredNames),
        });
        return { status: "noop", resolvedCount: 0, remainingCount: pageDeferredNames.size };
      }

      if (activeAbort) {
        activeAbort.abort();
      }
      const controller = new AbortController();
      activeAbort = controller;
      const reqId = ++activeRequestId;

      params.onStateChange({
        isEnriching: true,
        retryableNames: Array.from(pageDeferredNames),
      });

      try {
        const statsByName = await params.fetchStats(missingNames, controller.signal);
        if (controller.signal.aborted || reqId !== activeRequestId) {
          return { status: "aborted", resolvedCount: 0, remainingCount: missingNames.length };
        }

        const resolved = statsByName || {};
        const resolvedKeys = Object.keys(resolved);

        // Update deferred set BEFORE notifying caller (so synchronous re-renders see final state)
        let remainingCount = 0;
        for (const name of missingNames) {
          if (resolved[name]) {
            pageDeferredNames.delete(name);
          } else {
            pageDeferredNames.add(name);
            remainingCount += 1;
          }
        }

        activeAbort = null;
        if (resolvedKeys.length > 0) {
          params.onStatsResolved(resolved);
        }

        params.onStateChange({
          isEnriching: false,
          retryableNames: Array.from(pageDeferredNames),
        });
        return { status: "completed", resolvedCount: resolvedKeys.length, remainingCount };
      } catch {
        if (controller.signal.aborted || reqId !== activeRequestId) {
          return { status: "aborted", resolvedCount: 0, remainingCount: missingNames.length };
        }
        for (const name of missingNames) {
          pageDeferredNames.add(name);
        }
        activeAbort = null;
        params.onStateChange({
          isEnriching: false,
          retryableNames: Array.from(pageDeferredNames),
        });
        return { status: "failed", resolvedCount: 0, remainingCount: missingNames.length };
      }
    },

    cancelActive(onStateChange?: (state: S3PageEnrichState) => void) {
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      activeRequestId += 1;
      onStateChange?.({
        isEnriching: false,
        retryableNames: Array.from(pageDeferredNames),
      });
    },
  };
}

/**
 * Resolves a node's effective resync queue length, preferring `NodeResp.resyncQueueLen`
 * introduced in Garage v2.5.0 (`GetClusterStatus`) and falling back to
 * `NodeStatistics.blockManagerStats.resyncQueueLen` on Garage v2.3–v2.4.
 */
export function mergeNodeResyncQueueLen(
  statusResyncQueueLen?: number | null,
  blockManagerResyncQueueLen?: number | null
): number | null {
  if (typeof statusResyncQueueLen === "number" && Number.isFinite(statusResyncQueueLen)) {
    return statusResyncQueueLen;
  }
  if (
    typeof blockManagerResyncQueueLen === "number" &&
    Number.isFinite(blockManagerResyncQueueLen)
  ) {
    return blockManagerResyncQueueLen;
  }
  return null;
}

export interface FormattedConnectionParameters {
  region: string;
  s3Endpoint: string | null;
  s3AddressingStyle: "Path-style" | "Virtual-host" | null;
  k2vEndpoint: string | null;
}

export function formatConnectionParameters(
  conn?: ConnectionParameters | null
): FormattedConnectionParameters | null {
  if (!conn || typeof conn.region !== "string" || !conn.region.trim()) {
    return null;
  }
  return {
    region: conn.region.trim(),
    s3Endpoint: conn.s3Endpoint?.trim() || null,
    s3AddressingStyle:
      typeof conn.s3UsePathStyle === "boolean"
        ? conn.s3UsePathStyle
          ? "Path-style"
          : "Virtual-host"
        : null,
    k2vEndpoint: conn.k2vEndpoint?.trim() || null,
  };
}
