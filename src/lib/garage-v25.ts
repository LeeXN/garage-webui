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
 * Matches Garage v2.5.x – v2.x Admin API v2 line (`ListBucketsInfo`, `ListKeysInfo`,
 * `offset`/`limit` list pagination, `NodeResp.resyncQueueLen`, `connectionParameters`).
 * Intentionally excludes Garage v3.0+ (tracked separately in Issue #5).
 */
export function isGarageV25Line(version?: string | null): boolean {
  const parsed = parseGarageSemver(version);
  if (!parsed) return false;
  return parsed.major === 2 && parsed.minor >= 5;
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
 * Detects an unsupported/missing endpoint HTTP error (404 / 405 / 501, or Garage's
 * HTTP 400 "Bad request: Unknown API endpoint") so fallback ONLY happens when the
 * server genuinely lacks a v2.5+ endpoint — NEVER on 500/503/timeout or bad parameters.
 */
export function isEndpointNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: number; message?: string };
  if (e.status === 404 || e.status === 405 || e.status === 501) {
    return true;
  }
  if (
    typeof e.message === "string" &&
    /\b(unknown(?:\s+api)?\s+endpoint|not found|404)\b/i.test(e.message)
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

export function normalizeBucketInfoEntry(raw: Partial<BucketInfo> & { id: string }): Bucket {
  return {
    id: String(raw.id),
    globalAliases: Array.isArray(raw.globalAliases) ? raw.globalAliases : [],
    localAliases: Array.isArray(raw.localAliases) ? raw.localAliases : [],
    objects: typeof raw.objects === "number" ? raw.objects : 0,
    bytes: typeof raw.bytes === "number" ? raw.bytes : 0,
    quotas: raw.quotas ?? { maxSize: null, maxObjects: null },
    websiteAccess: typeof raw.websiteAccess === "boolean" ? raw.websiteAccess : undefined,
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

/**
 * Fetches one page of buckets with stats:
 * - On confirmed Garage v2.5+: uses a single `GET /v2/ListBucketsInfo?limit=pageSize+1(&offset=...)`.
 *   NEVER falls back to an N+1 storm on 5xx/network errors.
 * - On confirmed Garage v2.1–v2.4 (or unknown version returning 404/405/501): uses legacy
 *   `ListBuckets`, slices the requested page FIRST, and fetches `GetBucketInfo` ONLY for the
 *   current page's items (preventing full-cluster N+1 even on older Garage servers!).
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
    const raw = await params.fetchJson<Array<Partial<BucketInfo> & { id: string }>>(url);
    const normalized = (Array.isArray(raw) ? raw : []).map(normalizeBucketInfoEntry);
    const page = sliceInclusiveKeysetPage(normalized, pageSize, (b) => b.id);
    return { ...page, source: "v2.5-bulk" };
  };

  if (isV25) {
    return tryBulk();
  }

  if (!isPreV25) {
    // Unknown version: probe v2.5 bulk endpoint once; fall back ONLY on 404/405/501
    try {
      return await tryBulk();
    } catch (err) {
      if (!isEndpointNotFoundError(err)) {
        throw err;
      }
    }
  }

  // Legacy path (v2.1–v2.4): fetch lightweight list, slice ONLY current page, then enrich ONLY this page!
  const allBasic = await params.fetchJson<Bucket[]>("/v2/ListBuckets");
  const list = Array.isArray(allBasic) ? allBasic : [];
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
          return normalizeBucketInfoEntry(b);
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
 * - On confirmed Garage v2.1–v2.4 (or unknown version returning 404/405/501): uses legacy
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
    const raw = await params.fetchJson<RawListKeyEntry[]>(url);
    const normalized = (Array.isArray(raw) ? raw : []).map(normalizeKeyInfoEntry);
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

  const allKeys = await params.fetchJson<RawListKeyEntry[]>("/v2/ListKeys");
  const normalized = (Array.isArray(allKeys) ? allKeys : []).map(normalizeKeyInfoEntry);
  const pageSlice = sliceLegacyKeysetPage(normalized, params.offset, pageSize, (k) => k.id);

  return {
    items: pageSlice.items,
    hasMore: pageSlice.hasMore,
    nextOffset: pageSlice.nextOffset,
    source: "legacy-fallback",
    totalCount: normalized.length,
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
