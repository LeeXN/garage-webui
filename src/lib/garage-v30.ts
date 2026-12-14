import type {
  BucketAnonymousAccess,
  BucketInfo,
  BucketWebsiteAccess,
  WebsiteRoutingRule,
} from "@/hooks/use-garage";

function parseGarageSemverV3(version?: string | null): {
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
 * Matches Garage v3.0.0+ (including v3.0.0-beta1) where Admin API v2 introduces:
 * - unified `BucketWebsiteAccess` object (and config preservation when disabling website)
 * - bucket-level `anonymousAccess` (`allowedOperations`)
 * - bucket `tags` and S3 object tagging
 * - removal of `freeform` statistics fields and `LocalGetNodeInfoResponse.isUp`
 */
export function isGarageV3Line(version?: string | null): boolean {
  const parsed = parseGarageSemverV3(version);
  if (!parsed) return false;
  return parsed.major >= 3;
}

// --- Unified Website Access (Garage v2.x boolean + websiteConfig vs v3.0+ BucketWebsiteAccess object) ---

export interface NormalizedBucketWebsite {
  enabled: boolean;
  indexDocument: string | null;
  errorDocument: string | null;
  routingRules: WebsiteRoutingRule[];
  isV3Schema: boolean;
}

/**
 * Safely determines whether static website hosting is enabled across both
 * Garage v2.x (`websiteAccess: boolean`) and Garage v3.0+ (`websiteAccess: { enabled: boolean }`).
 * Never treats `{ enabled: false }` as truthy!
 */
export function isBucketWebsiteEnabled(
  bucket?: Pick<BucketInfo, "websiteAccess"> | { websiteAccess?: boolean | BucketWebsiteAccess | null } | null
): boolean {
  if (!bucket || bucket.websiteAccess == null) return false;
  if (typeof bucket.websiteAccess === "boolean") {
    return bucket.websiteAccess;
  }
  return Boolean(bucket.websiteAccess.enabled);
}

/**
 * Normalizes bucket website configuration across Garage v2.1–v2.6 and Garage v3.0+.
 */
export function normalizeBucketWebsite(
  bucket?: Pick<BucketInfo, "websiteAccess" | "websiteConfig"> | null
): NormalizedBucketWebsite {
  if (!bucket) {
    return {
      enabled: false,
      indexDocument: null,
      errorDocument: null,
      routingRules: [],
      isV3Schema: false,
    };
  }

  if (typeof bucket.websiteAccess === "object" && bucket.websiteAccess !== null) {
    return {
      enabled: Boolean(bucket.websiteAccess.enabled),
      indexDocument: bucket.websiteAccess.indexDocument ?? null,
      errorDocument: bucket.websiteAccess.errorDocument ?? null,
      routingRules: Array.isArray(bucket.websiteAccess.routingRules)
        ? bucket.websiteAccess.routingRules
        : [],
      isV3Schema: true,
    };
  }

  return {
    enabled: Boolean(bucket.websiteAccess),
    indexDocument: bucket.websiteConfig?.indexDocument ?? null,
    errorDocument: bucket.websiteConfig?.errorDocument ?? null,
    routingRules: Array.isArray(bucket.websiteConfig?.routingRules)
      ? bucket.websiteConfig.routingRules
      : [],
    isV3Schema: false,
  };
}

// --- Bucket Anonymous Access (Garage v3.0.0-beta1+) ---

export const ANONYMOUS_READ_OPERATIONS = [
  "GetObject",
  "HeadObject",
  "ListObjectsV2",
  "ListObjects",
  "HeadBucket",
  "GetBucketLocation",
  "GetBucketVersioning",
  "GetBucketAcl",
  "GetObjectTagging",
  "ListMultipartUploads",
  "ListParts",
] as const;

export const ANONYMOUS_WRITE_OPERATIONS = [
  "PutObject",
  "PostObject",
  "CopyObject",
  "DeleteObject",
  "DeleteObjects",
  "PutObjectTagging",
  "DeleteObjectTagging",
  "CreateMultipartUpload",
  "UploadPart",
  "UploadPartCopy",
  "CompleteMultipartUpload",
  "AbortMultipartUpload",
] as const;

export const ANONYMOUS_OWNER_OPERATIONS = [
  "CreateBucket",
  "DeleteBucket",
  "GetBucketWebsite",
  "PutBucketWebsite",
  "DeleteBucketWebsite",
  "GetBucketCors",
  "PutBucketCors",
  "DeleteBucketCors",
  "GetBucketLifecycleConfiguration",
  "PutBucketLifecycleConfiguration",
  "DeleteBucketLifecycle",
  "GetBucketTagging",
  "PutBucketTagging",
  "DeleteBucketTagging",
] as const;

export const ALL_IMPLEMENTED_S3_OPERATIONS = new Set<string>([
  ...ANONYMOUS_READ_OPERATIONS,
  ...ANONYMOUS_WRITE_OPERATIONS,
  ...ANONYMOUS_OWNER_OPERATIONS,
  "*",
]);

const READ_OP_SET = new Set<string>(ANONYMOUS_READ_OPERATIONS);
const WRITE_OP_SET = new Set<string>(ANONYMOUS_WRITE_OPERATIONS);
const OWNER_OP_SET = new Set<string>(ANONYMOUS_OWNER_OPERATIONS);

export type AnonymousOperationCategory = "read" | "write" | "owner" | "wildcard" | "unknown";

export function classifyAnonymousOperation(op: string): AnonymousOperationCategory {
  if (op === "*") return "wildcard";
  if (OWNER_OP_SET.has(op)) return "owner";
  if (WRITE_OP_SET.has(op)) return "write";
  if (READ_OP_SET.has(op)) return "read";
  return "unknown";
}

/**
 * Validates, deduplicates, and sorts S3 operation names for Garage v3.0+
 * `BucketAnonymousAccess.allowedOperations` (matching Garage's CRDT sort + dedup).
 */
export function normalizeAnonymousOperations(ops: string[]): string[] {
  const cleaned = ops.map((o) => String(o).trim()).filter(Boolean);
  for (const op of cleaned) {
    if (!ALL_IMPLEMENTED_S3_OPERATIONS.has(op)) {
      throw new Error(`Unsupported S3 operation for anonymous access: "${op}"`);
    }
  }
  return Array.from(new Set(cleaned)).sort();
}

export interface AnonymousAccessRiskAssessment {
  level: "none" | "read" | "write" | "critical";
  hasWildcard: boolean;
  hasOwnerOps: boolean;
  hasWriteOps: boolean;
  hasReadOps: boolean;
  requiresExplicitCheckbox: boolean;
  summary: string;
}

export function assessAnonymousAccessRisk(ops: string[]): AnonymousAccessRiskAssessment {
  const normalized = Array.from(new Set(ops.map((o) => o.trim()).filter(Boolean)));
  if (normalized.length === 0) {
    return {
      level: "none",
      hasWildcard: false,
      hasOwnerOps: false,
      hasWriteOps: false,
      hasReadOps: false,
      requiresExplicitCheckbox: false,
      summary: "Anonymous access is disabled (all requests require valid S3 credentials).",
    };
  }

  const hasWildcard = normalized.includes("*");
  const hasOwnerOps = normalized.some((o) => OWNER_OP_SET.has(o));
  const hasWriteOps = normalized.some((o) => WRITE_OP_SET.has(o));
  const hasReadOps = normalized.some((o) => READ_OP_SET.has(o));

  if (hasWildcard || hasOwnerOps) {
    return {
      level: "critical",
      hasWildcard,
      hasOwnerOps,
      hasWriteOps,
      hasReadOps,
      requiresExplicitCheckbox: true,
      summary: hasWildcard
        ? "Wildcard (*) grants unauthenticated users FULL access to all S3 operations on this bucket, including deletion and configuration changes."
        : "Selected operations allow unauthenticated users to inspect or modify bucket ownership/configuration settings.",
    };
  }

  if (hasWriteOps) {
    return {
      level: "write",
      hasWildcard: false,
      hasOwnerOps: false,
      hasWriteOps: true,
      hasReadOps,
      requiresExplicitCheckbox: true,
      summary:
        "Unauthenticated users on the network will be able to upload, overwrite, or delete objects in this bucket without credentials.",
    };
  }

  return {
    level: "read",
    hasWildcard: false,
    hasOwnerOps: false,
    hasWriteOps: false,
    hasReadOps: true,
    requiresExplicitCheckbox: false,
    summary:
      "Selected read operations will be publicly accessible without S3 authentication.",
  };
}

export function anonymousAccessEqual(
  a?: BucketAnonymousAccess | null,
  b?: BucketAnonymousAccess | null
): boolean {
  const listA = Array.from(new Set((a?.allowedOperations ?? []).map((x) => x.trim()).filter(Boolean))).sort();
  const listB = Array.from(new Set((b?.allowedOperations ?? []).map((x) => x.trim()).filter(Boolean))).sort();
  return JSON.stringify(listA) === JSON.stringify(listB);
}

export type VerifiedAnonymousAccessOutcome =
  | { status: "ok"; updated: BucketInfo }
  | { status: "cancelled" }
  | { status: "stale"; reason: string; latestBucket?: BucketInfo }
  | { status: "not_applied"; reason: string; updated?: BucketInfo };

/**
 * Re-fetches the latest bucket info before saving `anonymousAccess`, ensuring:
 * 1. AbortSignal cancellation aborts cleanly before issuing UpdateBucket.
 * 2. Physical bucket ID and baseline `anonymousAccess` still match what the operator reviewed.
 * 3. Server response actually reflects the requested `allowedOperations`.
 */
export async function executeVerifiedAnonymousAccessSave(params: {
  expectedBucketId: string;
  baselineOperations: string[];
  nextOperations: string[];
  signal?: AbortSignal;
  fetchLatestBucket: (signal?: AbortSignal) => Promise<BucketInfo>;
  updateBucketAnonymousAccess: (
    bucketId: string,
    anonymousAccess: BucketAnonymousAccess
  ) => Promise<BucketInfo>;
}): Promise<VerifiedAnonymousAccessOutcome> {
  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  let latestBucket: BucketInfo;
  try {
    latestBucket = await params.fetchLatestBucket(params.signal);
  } catch (err: unknown) {
    const e = err as { name?: string };
    if (params.signal?.aborted || e?.name === "AbortError") {
      return { status: "cancelled" };
    }
    throw err;
  }

  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  if (!latestBucket || latestBucket.id !== params.expectedBucketId) {
    return {
      status: "stale",
      reason: "Unable to verify current bucket identity before updating anonymous access.",
    };
  }

  if (
    !anonymousAccessEqual(latestBucket.anonymousAccess, {
      allowedOperations: params.baselineOperations,
    })
  ) {
    return {
      status: "stale",
      reason:
        "Anonymous access settings were modified by another session before saving. Latest configuration has been reloaded — please review and try again.",
      latestBucket,
    };
  }

  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  const normalizedNext = normalizeAnonymousOperations(params.nextOperations);
  const updated = await params.updateBucketAnonymousAccess(latestBucket.id, {
    allowedOperations: normalizedNext,
  });

  if (!anonymousAccessEqual(updated?.anonymousAccess, { allowedOperations: normalizedNext })) {
    return {
      status: "not_applied",
      reason:
        "Garage did not apply the requested Anonymous Access configuration (verify Garage v3.0.0+ support and refresh).",
      updated,
    };
  }

  return { status: "ok", updated };
}

// --- Bucket & Object Tagging (Garage v3.0.0-beta1+) ---

export const MAX_BUCKET_TAGS = 50;
export const MAX_OBJECT_TAGS = 10;
export const MAX_TAG_KEY_LENGTH = 128;
export const MAX_TAG_VALUE_LENGTH = 256;

export function normalizeBucketTagsMap(
  tags?: Record<string, string> | null
): Record<string, string> {
  if (!tags || typeof tags !== "object") return {};
  const entries = Object.entries(tags).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length > MAX_BUCKET_TAGS) {
    throw new Error(`A bucket can have at most ${MAX_BUCKET_TAGS} tags.`);
  }
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of entries) {
    const key = String(rawKey).trim();
    const val = String(rawVal ?? "");
    if (!key) {
      throw new Error("Tag key cannot be empty.");
    }
    if (key.length > MAX_TAG_KEY_LENGTH) {
      throw new Error(`Tag key "${key.slice(0, 24)}..." exceeds ${MAX_TAG_KEY_LENGTH} characters.`);
    }
    if (val.length > MAX_TAG_VALUE_LENGTH) {
      throw new Error(`Tag value for "${key}" exceeds ${MAX_TAG_VALUE_LENGTH} characters.`);
    }
    if (key in out) {
      throw new Error(`Duplicate tag key "${key}".`);
    }
    out[key] = val;
  }
  return out;
}

export function bucketTagsEqual(
  a?: Record<string, string> | null,
  b?: Record<string, string> | null
): boolean {
  const norm = (m?: Record<string, string> | null) => {
    if (!m || typeof m !== "object") return {};
    const out: Record<string, string> = {};
    for (const key of Object.keys(m).sort()) {
      out[key] = String(m[key] ?? "");
    }
    return out;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

export type VerifiedBucketTagsOutcome =
  | { status: "ok"; updated: BucketInfo }
  | { status: "cancelled" }
  | { status: "stale"; reason: string; latestBucket?: BucketInfo }
  | { status: "not_applied"; reason: string; updated?: BucketInfo };

export async function executeVerifiedBucketTagsSave(params: {
  expectedBucketId: string;
  baselineTags: Record<string, string> | null | undefined;
  nextTags: Record<string, string>;
  signal?: AbortSignal;
  fetchLatestBucket: (signal?: AbortSignal) => Promise<BucketInfo>;
  updateBucketTags: (bucketId: string, tags: Record<string, string>) => Promise<BucketInfo>;
}): Promise<VerifiedBucketTagsOutcome> {
  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  const normalizedNext = normalizeBucketTagsMap(params.nextTags);

  let latestBucket: BucketInfo;
  try {
    latestBucket = await params.fetchLatestBucket(params.signal);
  } catch (err: unknown) {
    const e = err as { name?: string };
    if (params.signal?.aborted || e?.name === "AbortError") {
      return { status: "cancelled" };
    }
    throw err;
  }

  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  if (!latestBucket || latestBucket.id !== params.expectedBucketId) {
    return {
      status: "stale",
      reason: "Unable to verify current bucket identity before updating tags.",
    };
  }

  if (!bucketTagsEqual(latestBucket.tags, params.baselineTags)) {
    return {
      status: "stale",
      reason:
        "Bucket tags were modified by another session before saving. Latest tags have been reloaded — please try again.",
      latestBucket,
    };
  }

  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  const updated = await params.updateBucketTags(latestBucket.id, normalizedNext);
  if (!bucketTagsEqual(updated?.tags, normalizedNext)) {
    return {
      status: "not_applied",
      reason:
        "Garage did not apply the requested bucket tags (verify Garage v3.0.0+ support and refresh).",
      updated,
    };
  }

  return { status: "ok", updated };
}

export interface S3ObjectTag {
  Key: string;
  Value: string;
}

export type ObjectTagEntry = S3ObjectTag;

export type NormalizedObjectTagsResult =
  | { ok: true; tags: S3ObjectTag[] }
  | { ok: false; error: string };

export function normalizeObjectTagsInput(tags: unknown): NormalizedObjectTagsResult {
  if (!Array.isArray(tags)) {
    return { ok: false, error: "Tags must be an array." };
  }
  if (tags.length > MAX_OBJECT_TAGS) {
    return { ok: false, error: `An object can have at most ${MAX_OBJECT_TAGS} tags.` };
  }
  const seen = new Set<string>();
  const out: S3ObjectTag[] = [];
  for (const t of tags) {
    const entry = t as { Key?: unknown; Value?: unknown } | null | undefined;
    const key = String(entry?.Key ?? "").trim();
    const val = String(entry?.Value ?? "");
    if (!key) {
      return { ok: false, error: "Tag key cannot be empty." };
    }
    if (key.length > MAX_TAG_KEY_LENGTH) {
      return {
        ok: false,
        error: `Tag key "${key.slice(0, 24)}..." exceeds ${MAX_TAG_KEY_LENGTH} characters.`,
      };
    }
    if (val.length > MAX_TAG_VALUE_LENGTH) {
      return {
        ok: false,
        error: `Tag value for "${key}" exceeds ${MAX_TAG_VALUE_LENGTH} characters.`,
      };
    }
    if (seen.has(key)) {
      return { ok: false, error: `Duplicate tag key "${key}".` };
    }
    seen.add(key);
    out.push({ Key: key, Value: val });
  }
  return { ok: true, tags: out };
}
