import crypto from "node:crypto";
import { S3Client, ListObjectsV2Command } from "@aws-sdk/client-s3";
import {
  getAllowedS3EndpointOriginsCore,
  isAllowedS3EndpointCore,
  resolvePhysicalBucketIdCore,
  resolveTrustedClusterIdCore,
} from "./search-index-core.mjs";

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

export interface DownloadRefPayload {
  version: 1;
  bucketId: string;
  key: string;
  etag: string | null;
  accessKeyId: string;
  expiresAt: number;
}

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

export function getAuthTimeoutMs(): number {
  const ms = Number(process.env.SEARCH_AUTH_TIMEOUT_MS || 5000);
  if (!Number.isFinite(ms) || ms < 500) return 5000;
  return Math.floor(ms);
}

function combineSignalWithTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(Math.max(100, timeoutMs));
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export function getAllowedS3EndpointOrigins(): Set<string> {
  return getAllowedS3EndpointOriginsCore(process.env);
}

export function isAllowedS3Endpoint(candidate: string): boolean {
  return isAllowedS3EndpointCore(candidate, process.env);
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
 * Shared deterministic cluster identifier (identical to index-worker.mjs).
 */
export function getTrustedClusterId(): string {
  return resolveTrustedClusterIdCore(process.env);
}

/**
 * Live S3 authorization check using the caller's actual S3 credentials,
 * bounded by a hard timeout.
 */
export async function verifyS3ReadAccess(
  client: S3Client,
  bucket: string,
  prefix?: string,
  signal?: AbortSignal,
  timeoutMs: number = getAuthTimeoutMs()
): Promise<void> {
  const effectiveSignal = combineSignalWithTimeout(signal, timeoutMs);
  try {
    await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix || undefined,
        MaxKeys: 1,
      }),
      { abortSignal: effectiveSignal }
    );
  } catch (err: unknown) {
    const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
    if (signal?.aborted) {
      throw new SearchAuthError("Request aborted", 499, "ABORTED");
    }
    if (e?.name === "TimeoutError" || (e?.name === "AbortError" && effectiveSignal.aborted)) {
      throw new SearchAuthError("S3 authorization check timed out", 504, "AUTH_TIMEOUT");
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
    throw new SearchAuthError(
      e?.message || "Failed to verify S3 access",
      status && status >= 400 ? status : 502,
      "S3_AUTH_ERROR"
    );
  }
}

/**
 * Resolves physical Garage bucket ID via Admin API (localAlias -> globalAlias -> id),
 * bounded by a hard timeout.
 */
export async function resolvePhysicalBucketId(
  accessKeyId: string,
  bucketNameOrAlias: string,
  signal?: AbortSignal,
  timeoutMs: number = getAuthTimeoutMs()
): Promise<{ bucketId: string; permissions: { read: boolean; write: boolean; owner: boolean } } | null> {
  const adminToken = process.env.GARAGE_ADMIN_TOKEN;
  if (!adminToken) return null;

  return resolvePhysicalBucketIdCore({
    adminBaseUrl: process.env.GARAGE_API_BASE_URL || "http://localhost:3903",
    adminToken,
    accessKeyId,
    bucketNameOrAlias,
    signal,
    timeoutMs,
  });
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
export async function verifyAdminToken(
  authHeader: string | null,
  signal?: AbortSignal,
  timeoutMs: number = getAuthTimeoutMs()
): Promise<boolean> {
  if (!authHeader) return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const token = match[1].trim();
  if (!token) return false;

  const garageEndpoint = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").replace(/\/+$/, "");
  const effectiveSignal = combineSignalWithTimeout(signal, timeoutMs);
  try {
    const res = await fetch(`${garageEndpoint}/v2/GetClusterStatus`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: effectiveSignal,
    });
    return res.ok;
  } catch {
    return false;
  }
}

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

function signTokenPayload(payload: unknown): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getCursorSigningKey())
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

function verifySignedTokenPayload<T>(token: string, errorLabel: string): T {
  if (typeof token !== "string" || !token.includes(".")) {
    throw new SearchAuthError(`Invalid ${errorLabel}`, 400, "INVALID_CURSOR");
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    throw new SearchAuthError(`Invalid ${errorLabel} format`, 400, "INVALID_CURSOR");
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
    throw new SearchAuthError(`Invalid ${errorLabel} signature`, 400, "INVALID_CURSOR");
  }

  try {
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as T;
  } catch {
    throw new SearchAuthError(`Corrupted ${errorLabel}`, 400, "INVALID_CURSOR");
  }
}

export function signSearchCursor(payload: SearchCursorPayload): string {
  return signTokenPayload(payload);
}

/**
 * Verifies a signed search cursor and dispatches strictly by its signed `kind`,
 * allowing pagination to continue cleanly even if page 1 degraded from index -> scan.
 */
export function verifySearchCursorAuto(
  cursor: string,
  expectedScopes: { indexScopeHash: string | null; scanScopeHash: string }
): SearchCursorPayload {
  const parsed = verifySignedTokenPayload<SearchCursorPayload>(cursor, "search cursor");

  if (!parsed || parsed.version !== 1 || (parsed.kind !== "index" && parsed.kind !== "scan")) {
    throw new SearchAuthError("Unsupported search cursor version", 400, "INVALID_CURSOR");
  }
  if (typeof parsed.expiresAt !== "number" || Date.now() > parsed.expiresAt) {
    throw new SearchAuthError("Search cursor expired; please start a new search", 400, "CURSOR_EXPIRED");
  }

  if (parsed.kind === "index") {
    if (!expectedScopes.indexScopeHash || parsed.scopeHash !== expectedScopes.indexScopeHash) {
      throw new SearchAuthError("Search cursor does not match request scope", 400, "CURSOR_MISMATCH");
    }
  } else {
    if (parsed.scopeHash !== expectedScopes.scanScopeHash) {
      throw new SearchAuthError("Search cursor does not match request scope", 400, "CURSOR_MISMATCH");
    }
  }

  return parsed;
}

/**
 * Signs an indexed search result's physical object identity so download-ticket
 * can prove the alias has not been rebound between search time and download time.
 */
export function signDownloadRef(payload: Omit<DownloadRefPayload, "version">): string {
  return signTokenPayload({ version: 1, ...payload });
}

export function verifyDownloadRef(
  token: string,
  expected: { accessKeyId: string; key: string; etag?: string | null }
): DownloadRefPayload {
  const parsed = verifySignedTokenPayload<DownloadRefPayload>(token, "download reference");
  if (!parsed || parsed.version !== 1 || !parsed.bucketId || !parsed.key || !parsed.accessKeyId) {
    throw new SearchAuthError("Invalid download reference", 400, "INVALID_DOWNLOAD_REF");
  }
  if (typeof parsed.expiresAt !== "number" || Date.now() > parsed.expiresAt) {
    throw new SearchAuthError("Search result reference expired; please re-run search", 400, "DOWNLOAD_REF_EXPIRED");
  }
  if (parsed.accessKeyId !== expected.accessKeyId || parsed.key !== expected.key) {
    throw new SearchAuthError("Download reference does not match request", 403, "DOWNLOAD_REF_MISMATCH");
  }
  if (expected.etag && parsed.etag && parsed.etag !== expected.etag) {
    throw new SearchAuthError("Download reference ETag mismatch", 412, "DOWNLOAD_REF_MISMATCH");
  }
  return parsed;
}

/**
 * Acquires a concurrency slot for an on-demand S3 scan.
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
