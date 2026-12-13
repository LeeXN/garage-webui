import crypto from "node:crypto";
import { S3Client, ListObjectsV2Command } from "@aws-sdk/client-s3";

export class SearchAuthError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "SearchAuthError";
    this.status = status;
    this.code = code;
  }
}

export interface IndexScope {
  clusterId: string;
  bucketId: string;
}

export interface ScanCursorPayload {
  version: 1;
  kind: "scan";
  scopeHash: string;
  pageToken?: string;
  lastConsumedKey?: string;
  scannedObjects: number;
  expiresAt: number;
}

export interface IndexCursorPayload {
  version: 1;
  kind: "index";
  scopeHash: string;
  generation: string;
  lastId: number;
  expiresAt: number;
}

export type SearchCursorPayload = ScanCursorPayload | IndexCursorPayload;

const GLOBAL_KEY = "__garageSearchRuntimeState" as const;

interface SearchRuntimeState {
  ephemeralSecret: string;
  activeGlobalScans: number;
  activeUserScans: Map<string, number>;
}

function getRuntimeState(): SearchRuntimeState {
  const g = globalThis as unknown as Record<string, SearchRuntimeState | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      ephemeralSecret: crypto.randomBytes(32).toString("hex"),
      activeGlobalScans: 0,
      activeUserScans: new Map<string, number>(),
    };
  }
  return g[GLOBAL_KEY]!;
}

function getCursorSigningKey(): Buffer {
  const configured =
    process.env.SEARCH_CURSOR_SECRET ||
    process.env.SHARE_ENCRYPTION_SECRET ||
    getRuntimeState().ephemeralSecret;
  return crypto.createHash("sha256").update(configured).digest();
}

export function getCursorTtlMs(): number {
  const seconds = Number(process.env.SEARCH_CURSOR_TTL_SECONDS || 900);
  if (!Number.isFinite(seconds) || seconds < 30) return 900_000;
  return Math.floor(seconds * 1000);
}

/**
 * Returns the set of trusted S3 endpoint origins allowed by server configuration.
 */
export function getAllowedS3EndpointOrigins(): Set<string> {
  const origins = new Set<string>();
  const primary = process.env.S3_API_ENDPOINT || "http://localhost:3900";
  const rawList = [primary, ...(process.env.ALLOWED_S3_ENDPOINTS || "").split(",")];

  for (const item of rawList) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.add(parsed.origin.toLowerCase());
      }
    } catch {
      // ignore invalid configured entries
    }
  }
  return origins;
}

/**
 * Validates that a candidate endpoint URL belongs to the trusted server allowlist.
 * Prevents SSRF via client-supplied endpoints.
 */
export function isAllowedS3Endpoint(candidate: string): boolean {
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    const allowed = getAllowedS3EndpointOrigins();
    return allowed.has(parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Resolves the server-side S3 endpoint to use for internal requests.
 * Rejects untrusted client-supplied endpoints with 403.
 */
export function resolveTrustedS3Endpoint(requestedEndpoint?: string): string {
  const defaultEndpoint = (process.env.S3_API_ENDPOINT || "http://localhost:3900").replace(/\/+$/, "");
  if (!requestedEndpoint || !requestedEndpoint.trim()) {
    return defaultEndpoint;
  }
  const clean = requestedEndpoint.trim().replace(/\/+$/, "");
  if (!isAllowedS3Endpoint(clean)) {
    throw new SearchAuthError(
      "Untrusted S3 endpoint is not allowed by server configuration",
      403,
      "FORBIDDEN_ENDPOINT"
    );
  }
  return clean;
}

/**
 * Computes a deterministic, filesystem-safe cluster identifier from server config.
 */
export function getTrustedClusterId(): string {
  const explicit = process.env.SEARCH_INDEX_CLUSTER_ID?.trim();
  if (explicit) {
    const sanitized = explicit.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
    if (sanitized) return sanitized;
  }
  const adminBase = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").trim();
  try {
    const origin = new URL(adminBase).origin.toLowerCase();
    return "cluster-" + crypto.createHash("sha256").update(origin).digest("hex").slice(0, 12);
  } catch {
    return "default";
  }
}

/**
 * Live S3 authorization check using the caller's actual S3 credentials.
 * Must pass before reading any persistent index or issuing a download ticket.
 */
export async function verifyS3ReadAccess(
  client: S3Client,
  bucket: string,
  prefix?: string,
  signal?: AbortSignal
): Promise<void> {
  try {
    await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix || undefined,
        MaxKeys: 1,
      }),
      signal ? { abortSignal: signal } : undefined
    );
  } catch (err: unknown) {
    const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
    if (e?.name === "AbortError") {
      throw new SearchAuthError("Request aborted", 499, "ABORTED");
    }
    const status = e?.$metadata?.httpStatusCode;
    if (
      status === 403 ||
      status === 401 ||
      e?.name === "AccessDenied" ||
      e?.name === "InvalidAccessKeyId" ||
      e?.name === "SignatureDoesNotMatch"
    ) {
      throw new SearchAuthError("Access Denied", 403, "ACCESS_DENIED");
    }
    if (status === 404 || e?.name === "NoSuchBucket") {
      throw new SearchAuthError("Bucket not found", 404, "NO_SUCH_BUCKET");
    }
    throw new SearchAuthError(e?.message || "Failed to verify S3 access", status && status >= 400 ? status : 502, "S3_AUTH_ERROR");
  }
}

export interface GarageKeyBucketEntry {
  id: string;
  globalAliases?: string[];
  localAliases?: string[];
  permissions?: {
    read?: boolean;
    write?: boolean;
    owner?: boolean;
  };
}

/**
 * Resolves the physical Garage bucket ID for a given (accessKeyId, bucketNameOrAlias) pair.
 * Follows Garage S3 resolution precedence: localAlias -> globalAlias -> physical bucket ID.
 * Returns null if Admin API is unavailable or cannot reliably identify the bucket.
 */
export async function resolvePhysicalBucketId(
  accessKeyId: string,
  bucketNameOrAlias: string,
  signal?: AbortSignal
): Promise<{ bucketId: string; permissions: { read: boolean; write: boolean; owner: boolean } } | null> {
  const adminToken = process.env.GARAGE_ADMIN_TOKEN;
  if (!adminToken) return null;

  const garageEndpoint = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").replace(/\/+$/, "");
  try {
    const res = await fetch(
      `${garageEndpoint}/v2/GetKeyInfo?id=${encodeURIComponent(accessKeyId)}`,
      {
        headers: { Authorization: `Bearer ${adminToken}` },
        signal,
      }
    );
    if (!res.ok) return null;
    const keyData = (await res.json()) as { buckets?: GarageKeyBucketEntry[] };
    const buckets = Array.isArray(keyData.buckets) ? keyData.buckets : [];

    // 1. Local alias takes precedence for a key in Garage S3
    let matched = buckets.find((b) => b.localAliases?.includes(bucketNameOrAlias));
    // 2. Global alias
    if (!matched) {
      matched = buckets.find((b) => b.globalAliases?.includes(bucketNameOrAlias));
    }
    // 3. Direct physical bucket ID
    if (!matched) {
      matched = buckets.find((b) => b.id === bucketNameOrAlias);
    }

    if (!matched || !matched.id) return null;
    return {
      bucketId: matched.id,
      permissions: {
        read: Boolean(matched.permissions?.read),
        write: Boolean(matched.permissions?.write),
        owner: Boolean(matched.permissions?.owner),
      },
    };
  } catch {
    return null;
  }
}

export async function resolveIndexScope(
  accessKeyId: string,
  bucketNameOrAlias: string,
  signal?: AbortSignal
): Promise<IndexScope | null> {
  const resolved = await resolvePhysicalBucketId(accessKeyId, bucketNameOrAlias, signal);
  if (!resolved || !resolved.permissions.read) return null;
  return {
    clusterId: getTrustedClusterId(),
    bucketId: resolved.bucketId,
  };
}

/**
 * Verifies that an incoming HTTP request carries a valid Garage Admin bearer token.
 */
export async function verifyAdminToken(authHeader: string | null, signal?: AbortSignal): Promise<boolean> {
  if (!authHeader) return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const token = match[1].trim();
  if (!token) return false;

  const garageEndpoint = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").replace(/\/+$/, "");
  try {
    const res = await fetch(`${garageEndpoint}/v2/GetClusterStatus`, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Computes the binding hash for a search cursor so it cannot be replayed across users,
 * buckets, prefixes, queries, or modes.
 */
export function computeCursorScopeHash(params: {
  accessKeyId: string;
  bucket: string;
  prefix: string;
  foldedQuery: string;
  kind: "scan" | "index";
  bucketId?: string;
}): string {
  const input = [
    params.kind,
    params.accessKeyId,
    params.bucket,
    params.bucketId || "",
    params.prefix,
    params.foldedQuery,
  ].join("\0");
  return crypto.createHash("sha256").update(input).digest("base64url");
}

export function signSearchCursor(payload: SearchCursorPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getCursorSigningKey())
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifySearchCursor(
  cursor: string,
  expectedScopeHash: string,
  expectedKind?: "scan" | "index"
): SearchCursorPayload {
  if (typeof cursor !== "string" || !cursor.includes(".")) {
    throw new SearchAuthError("Invalid search cursor", 400, "INVALID_CURSOR");
  }
  const parts = cursor.split(".");
  if (parts.length !== 2) {
    throw new SearchAuthError("Invalid search cursor format", 400, "INVALID_CURSOR");
  }
  const [encoded, providedSig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", getCursorSigningKey())
    .update(encoded)
    .digest("base64url");

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new SearchAuthError("Invalid search cursor signature", 400, "INVALID_CURSOR");
  }

  let parsed: SearchCursorPayload;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as SearchCursorPayload;
  } catch {
    throw new SearchAuthError("Corrupted search cursor", 400, "INVALID_CURSOR");
  }

  if (!parsed || parsed.version !== 1) {
    throw new SearchAuthError("Unsupported search cursor version", 400, "INVALID_CURSOR");
  }
  if (typeof parsed.expiresAt !== "number" || Date.now() > parsed.expiresAt) {
    throw new SearchAuthError("Search cursor expired; please start a new search", 400, "CURSOR_EXPIRED");
  }
  if (parsed.scopeHash !== expectedScopeHash) {
    throw new SearchAuthError("Search cursor does not match request scope", 400, "CURSOR_MISMATCH");
  }
  if (expectedKind && parsed.kind !== expectedKind) {
    throw new SearchAuthError("Search cursor mode mismatch", 400, "CURSOR_MISMATCH");
  }

  return parsed;
}

/**
 * Acquires a concurrency slot for an on-demand S3 scan.
 * Enforces both global and per-user concurrency budgets.
 */
export function acquireScanSlot(accessKeyId: string): () => void {
  const state = getRuntimeState();
  const maxGlobal = Math.max(1, Number(process.env.SEARCH_SCAN_GLOBAL_CONCURRENCY || 2));
  const maxPerUser = Math.max(1, Number(process.env.SEARCH_SCAN_USER_CONCURRENCY || 1));

  const currentUser = state.activeUserScans.get(accessKeyId) || 0;
  if (currentUser >= maxPerUser) {
    throw new SearchAuthError(
      "Another scan is already running for this key; please wait or cancel it first",
      429,
      "USER_SCAN_LIMIT"
    );
  }
  if (state.activeGlobalScans >= maxGlobal) {
    throw new SearchAuthError(
      "Server scan capacity reached; please retry shortly",
      429,
      "GLOBAL_SCAN_LIMIT"
    );
  }

  state.activeGlobalScans += 1;
  state.activeUserScans.set(accessKeyId, currentUser + 1);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.activeGlobalScans = Math.max(0, state.activeGlobalScans - 1);
    const prev = state.activeUserScans.get(accessKeyId) || 0;
    if (prev <= 1) {
      state.activeUserScans.delete(accessKeyId);
    } else {
      state.activeUserScans.set(accessKeyId, prev - 1);
    }
  };
}
