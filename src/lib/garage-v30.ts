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
 * Matches verified Garage v3.0.x releases (including `v3.0.0-beta1`) where Admin API v2 introduces:
 * - unified `BucketWebsiteAccess` object (and config preservation when disabling website)
 * - bucket-level `anonymousAccess` (`allowedOperations`, read-only anonymous execution in beta1)
 * - bucket `tags` and S3 object tagging
 * - removal of `freeform` statistics fields and `LocalGetNodeInfoResponse.isUp`
 *
 * Intentionally scoped to `v3.0.x` so unverified future major/minor versions (e.g. `v4.x`)
 * are not silently assumed compatible.
 */
export function isGarageV3Line(version?: string | null): boolean {
  const parsed = parseGarageSemverV3(version);
  if (!parsed) return false;
  return parsed.major === 3 && parsed.minor === 0;
}

/**
 * Counts Unicode scalar values (code points), matching Rust `str::chars().count()`
 * used by Garage's tagging validators.
 */
export function codePointLength(str: string): number {
  return Array.from(str).length;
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
 * Never treats `{ enabled: false }` as truthy.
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
 * Normalizes bucket website configuration across Garage v2.1–v2.6 and Garage v3.0.x.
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

/**
 * Builds the `UpdateBucket.websiteAccess` payload for disabling website access.
 *
 * On Garage v3.0.0-beta1, `admin/bucket.rs` has an upstream bug:
 * `let error_document = wa.error_document.or(old_config.index_document.clone());`
 * Explicitly forwarding existing non-empty `indexDocument` & `errorDocument` when disabling
 * prevents Garage v3.0.0-beta1 from overwriting a configured `errorDocument` (e.g. `404.html`)
 * with `indexDocument` (`index.html`).
 */
export function buildDisableWebsitePayload(
  currentWebsite: NormalizedBucketWebsite,
  preservesConfigOnDisable: boolean
): BucketWebsiteAccess {
  if (!preservesConfigOnDisable) {
    return { enabled: false };
  }
  const payload: BucketWebsiteAccess = { enabled: false };
  if (currentWebsite.indexDocument) {
    payload.indexDocument = currentWebsite.indexDocument;
  }
  if (currentWebsite.errorDocument) {
    payload.errorDocument = currentWebsite.errorDocument;
  }
  return payload;
}

export type WebsiteUpdateVerificationStatus =
  | "ok"
  | "failed"
  | "beta1_error_doc_quirk"
  | "config_changed";

export interface WebsiteUpdateVerification {
  status: WebsiteUpdateVerificationStatus;
  message: string;
}

/**
 * Returns true when an `UpdateBucket.websiteAccess` write on Garage v3.0.0-beta1 will hit
 * the upstream `src/api/admin/bucket.rs:352` quirk (`wa.error_document.or(old_config.index_document)`),
 * causing an unset/cleared `errorDocument` to default to the bucket's previous `indexDocument`.
 */
export function willTriggerBeta1NullErrorDocumentQuirk(
  before: NormalizedBucketWebsite,
  desiredErrorDocument: string | null,
  preservesConfigOnDisable: boolean
): boolean {
  return preservesConfigOnDisable && desiredErrorDocument === null && Boolean(before.indexDocument);
}

/**
 * Unified full-config verification for ALL 4 `UpdateBucket.websiteAccess` write paths
 * (Enable, Disable, Save Documents, and Add/Delete Routing Rules).
 *
 * Always checks the full returned website configuration (`enabled`, `indexDocument`,
 * `errorDocument`, `routingRules`) and accurately detects Garage v3.0.0-beta1's upstream
 * fallback to `before.indexDocument` (even when `indexDocument` itself changed in the same save).
 */
export function verifyWebsiteUpdateResult(params: {
  actionLabel: string;
  successMessage: string;
  before: NormalizedBucketWebsite;
  expected: {
    enabled: boolean;
    indexDocument?: string | null;
    errorDocument?: string | null;
    routingRules?: WebsiteRoutingRule[];
  };
  after: NormalizedBucketWebsite;
  preservesConfigOnDisable: boolean;
  routingRulesEqual: (a: WebsiteRoutingRule[], b: WebsiteRoutingRule[]) => boolean;
}): WebsiteUpdateVerification {
  const {
    actionLabel,
    successMessage,
    before,
    expected,
    after,
    preservesConfigOnDisable,
    routingRulesEqual,
  } = params;

  if (after.enabled !== expected.enabled) {
    return {
      status: "failed",
      message: `Garage did not ${expected.enabled ? "enable" : "disable"} website access.`,
    };
  }

  if (
    expected.routingRules !== undefined &&
    !routingRulesEqual(after.routingRules, expected.routingRules)
  ) {
    return {
      status: "failed",
      message:
        "Garage did not apply the requested Website Routing Rules (verify Garage v2.3.0+ support and refresh).",
    };
  }

  if (
    expected.indexDocument !== undefined &&
    after.indexDocument !== expected.indexDocument
  ) {
    return {
      status: "failed",
      message: "Garage did not apply the requested index document change.",
    };
  }

  if (
    expected.errorDocument !== undefined &&
    after.errorDocument !== expected.errorDocument
  ) {
    // Exact upstream Garage v3.0.0-beta1 quirk (src/api/admin/bucket.rs:352):
    // `let error_document = wa.error_document.or(old_config.index_document.clone());`
    if (
      preservesConfigOnDisable &&
      expected.errorDocument === null &&
      before.indexDocument !== null &&
      after.errorDocument === before.indexDocument
    ) {
      return {
        status: "beta1_error_doc_quirk",
        message: `${actionLabel}, but Garage v3.0.0-beta1 defaulted the unset Error Document to the previous Index Document ("${before.indexDocument}") due to a known upstream beta1 quirk.`,
      };
    }

    return {
      status: "config_changed",
      message: `${actionLabel}, but Error Document changed to ${after.errorDocument ? `"${after.errorDocument}"` : "unset"} instead of ${expected.errorDocument ? `"${expected.errorDocument}"` : "unset"}. Please review your website configuration.`,
    };
  }

  return {
    status: "ok",
    message: successMessage,
  };
}

export type WebsiteDisableVerification =
  | { status: "not_disabled"; message: string }
  | { status: "ok"; message: string }
  | { status: "beta1_error_doc_quirk"; message: string }
  | { status: "config_changed"; message: string };

/**
 * Verifies the full returned website configuration after disabling website access.
 * Delegates to `verifyWebsiteUpdateResult` so all 4 website write paths share one contract.
 */
export function verifyWebsiteDisableResult(params: {
  before: NormalizedBucketWebsite;
  after: NormalizedBucketWebsite;
  preservesConfigOnDisable: boolean;
  routingRulesEqual: (a: WebsiteRoutingRule[], b: WebsiteRoutingRule[]) => boolean;
}): WebsiteDisableVerification {
  const { before, after, preservesConfigOnDisable, routingRulesEqual } = params;
  if (after.enabled) {
    return {
      status: "not_disabled",
      message: "Garage did not disable website access.",
    };
  }
  if (!preservesConfigOnDisable) {
    return {
      status: "ok",
      message: "Website access disabled and website configuration cleared",
    };
  }

  const res = verifyWebsiteUpdateResult({
    actionLabel: "Website access disabled",
    successMessage: "Website access disabled (configuration preserved)",
    before,
    expected: {
      enabled: false,
      indexDocument: before.indexDocument,
      errorDocument: before.errorDocument,
      routingRules: before.routingRules,
    },
    after,
    preservesConfigOnDisable: true,
    routingRulesEqual,
  });

  if (res.status === "ok") return { status: "ok", message: res.message };
  if (res.status === "beta1_error_doc_quirk") {
    return { status: "beta1_error_doc_quirk", message: res.message };
  }
  return {
    status: "config_changed",
    message:
      "Website access disabled, but the returned website configuration differs from the previous settings. Please review before re-enabling.",
  };
}

// --- Bucket Anonymous Access (Garage v3.0.0-beta1) ---

/**
 * Exact set of S3 operations that Garage v3.0.0-beta1 actually dispatches on `ctx.anon`
 * (without requiring S3 authentication) in `src/api/s3/api_server.rs:214-315` and
 * `allow_anonymous_operation()` (`Authorization::Read`).
 *
 * All other S3 operations (including Write, Owner, and authenticated-only Read endpoints
 * such as `HeadBucket`, `GetBucketLocation`, `GetBucketVersioning`, `GetBucketAcl`, and
 * `ListMultipartUploads`) are rejected without credentials in v3.0.0-beta1.
 */
export const SUPPORTED_ANONYMOUS_OPERATIONS = [
  "GetObject",
  "HeadObject",
  "GetObjectTagging",
  "ListObjectsV2",
  "ListObjects",
  "ListParts",
] as const;

export const ANONYMOUS_WILDCARD = "*" as const;

/**
 * Complete set of endpoint names accepted by Garage v3.0.0-beta1's Admin API
 * (`ALL_ENDPOINT_NAMES` + `"*"`), used only to recognize and display pre-existing
 * operations that may have been configured via CLI even though S3 execution rejects them.
 */
export const ALL_ADMIN_ACCEPTED_S3_OPERATIONS = new Set<string>([
  ...SUPPORTED_ANONYMOUS_OPERATIONS,
  "HeadBucket",
  "GetBucketLocation",
  "GetBucketVersioning",
  "GetBucketAcl",
  "ListMultipartUploads",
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
  ANONYMOUS_WILDCARD,
]);

const SUPPORTED_ANON_OP_SET = new Set<string>(SUPPORTED_ANONYMOUS_OPERATIONS);

export type AnonymousOperationCategory = "read" | "wildcard" | "inactive" | "unknown";

export function classifyAnonymousOperation(op: string): AnonymousOperationCategory {
  if (op === ANONYMOUS_WILDCARD) return "wildcard";
  if (SUPPORTED_ANON_OP_SET.has(op)) return "read";
  if (ALL_ADMIN_ACCEPTED_S3_OPERATIONS.has(op)) return "inactive";
  return "unknown";
}

export function isSupportedAnonymousOperation(op: string): boolean {
  return op === ANONYMOUS_WILDCARD || SUPPORTED_ANON_OP_SET.has(op);
}

export function partitionAnonymousOperations(ops: string[]): {
  active: string[];
  inactive: string[];
} {
  const uniqueSorted = Array.from(new Set(ops.map((o) => String(o).trim()).filter(Boolean))).sort();
  const active: string[] = [];
  const inactive: string[] = [];
  for (const op of uniqueSorted) {
    if (isSupportedAnonymousOperation(op)) {
      active.push(op);
    } else {
      inactive.push(op);
    }
  }
  return { active, inactive };
}

/**
 * Validates, deduplicates, and sorts S3 operation names for Garage v3.0.0-beta1
 * `BucketAnonymousAccess.allowedOperations`.
 *
 * Only operations actually executable anonymously in v3.0.0-beta1 (the 6 supported read
 * operations + `"*"`) may be newly added. Pre-existing server operations passed via
 * `existingServerOperations` may be preserved (or removed by omitting them), preventing
 * silent mutation of CLI-configured entries while blocking new ineffective operations.
 */
export function normalizeAnonymousOperations(
  ops: string[],
  existingServerOperations: string[] = []
): string[] {
  const existingSet = new Set(existingServerOperations.map((o) => String(o).trim()).filter(Boolean));
  const cleaned = ops.map((o) => String(o).trim()).filter(Boolean);
  for (const op of cleaned) {
    if (isSupportedAnonymousOperation(op)) continue;
    // Preserve any pre-existing operation already stored on the server verbatim
    // (even if not in our known v3.0.0-beta1 list, e.g. future Garage releases or CLI config).
    if (existingSet.has(op)) continue;
    if (ALL_ADMIN_ACCEPTED_S3_OPERATIONS.has(op)) {
      throw new Error(
        `Operation "${op}" cannot execute anonymously in Garage v3.0.0-beta1 (requires S3 authentication).`
      );
    }
    throw new Error(`Unsupported S3 operation for anonymous access: "${op}"`);
  }
  return Array.from(new Set(cleaned)).sort();
}

export interface AnonymousAccessRiskAssessment {
  level: "none" | "inactive_only" | "read" | "wildcard";
  hasWildcard: boolean;
  activeCount: number;
  inactiveCount: number;
  requiresExplicitCheckbox: boolean;
  summary: string;
}

export function assessAnonymousAccessRisk(ops: string[]): AnonymousAccessRiskAssessment {
  const { active, inactive } = partitionAnonymousOperations(ops);
  const total = active.length + inactive.length;

  if (total === 0) {
    return {
      level: "none",
      hasWildcard: false,
      activeCount: 0,
      inactiveCount: 0,
      requiresExplicitCheckbox: false,
      summary: "Anonymous access is disabled (all S3 requests require valid credentials).",
    };
  }

  const hasWildcard = active.includes(ANONYMOUS_WILDCARD);

  if (hasWildcard) {
    return {
      level: "wildcard",
      hasWildcard: true,
      activeCount: active.length,
      inactiveCount: inactive.length,
      requiresExplicitCheckbox: true,
      summary:
        'Wildcard (*) allows unauthenticated public access to all supported anonymous read operations (in Garage v3.0.0-beta1: GetObject, HeadObject, GetObjectTagging, ListObjects, ListObjectsV2, and ListParts). Write and owner operations remain blocked without credentials, but future Garage releases may expand anonymous read endpoints.',
    };
  }

  if (active.length === 0 && inactive.length > 0) {
    return {
      level: "inactive_only",
      hasWildcard: false,
      activeCount: 0,
      inactiveCount: inactive.length,
      requiresExplicitCheckbox: false,
      summary: `${inactive.length} operation(s) stored on the server are inactive in Garage v3.0.0-beta1 (they still require S3 authentication). Consider removing them so future Garage upgrades do not unexpectedly expose them.`,
    };
  }

  return {
    level: "read",
    hasWildcard: false,
    activeCount: active.length,
    inactiveCount: inactive.length,
    requiresExplicitCheckbox: false,
    summary:
      inactive.length > 0
        ? `Selected read operations (${active.join(", ")}) will be publicly accessible without S3 credentials. Note: ${inactive.length} additional operation(s) stored on the bucket remain inactive in Garage v3.0.0-beta1.`
        : `Selected read operations (${active.join(", ")}) will be publicly accessible without S3 credentials.`,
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

  const normalizedNext = normalizeAnonymousOperations(
    params.nextOperations,
    params.baselineOperations
  );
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

// --- Bucket & Object Tagging (Garage v3.0.0-beta1) ---

/** Garage v3.0.0-beta1 S3 PutBucketTagging limit (`BUCKET_MAX_TAGS = 10` in `src/api/s3/tagging.rs:15`). */
export const MAX_BUCKET_TAGS_S3 = 10;
/** Soft Admin API guardrail (Garage Admin API accepts a TagMap directly; exceeding 10 breaks S3 PutBucketTagging round-trips). */
export const MAX_BUCKET_TAGS_ADMIN = 50;
export const MAX_BUCKET_TAGS = MAX_BUCKET_TAGS_ADMIN;
export const MAX_OBJECT_TAGS = 10;
export const MAX_TAG_KEY_LENGTH = 128;
export const MAX_TAG_VALUE_LENGTH = 256;

function createNullProtoRecord(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

/**
 * Validates and normalizes a bucket tag map without mutating/trimming existing keys,
 * using Unicode scalar-value lengths (`codePointLength`) and prototype-safe dictionaries
 * (`Object.create(null)` + `Object.hasOwn`) so keys like `constructor` or `__proto__` are safe.
 */
export function normalizeBucketTagsMap(
  tags?: Record<string, string> | null
): Record<string, string> {
  const out = createNullProtoRecord();
  if (!tags || typeof tags !== "object") return out;

  const keys = Object.keys(tags).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.length > MAX_BUCKET_TAGS_ADMIN) {
    throw new Error(`A bucket can have at most ${MAX_BUCKET_TAGS_ADMIN} tags via Admin API.`);
  }
  for (const rawKey of keys) {
    const key = String(rawKey);
    const val = String(tags[rawKey] ?? "");
    if (key.length === 0) {
      throw new Error("Tag key cannot be empty.");
    }
    if (codePointLength(key) > MAX_TAG_KEY_LENGTH) {
      throw new Error(
        `Tag key "${Array.from(key).slice(0, 24).join("")}..." exceeds ${MAX_TAG_KEY_LENGTH} characters.`
      );
    }
    if (codePointLength(val) > MAX_TAG_VALUE_LENGTH) {
      throw new Error(`Tag value for "${key}" exceeds ${MAX_TAG_VALUE_LENGTH} characters.`);
    }
    if (Object.hasOwn(out, key)) {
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
  const entries = (m?: Record<string, string> | null): Array<[string, string]> => {
    if (!m || typeof m !== "object") return [];
    return Object.keys(m)
      .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
      .map((k) => [k, String(m[k] ?? "")]);
  };
  return JSON.stringify(entries(a)) === JSON.stringify(entries(b));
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

/**
 * Validates S3 object tags WITHOUT trimming keys (so modifying one tag never silently
 * rewrites another tag's exact key), using Unicode code-point counting (`codePointLength`).
 */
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
    const key = String(entry?.Key ?? "");
    const val = String(entry?.Value ?? "");
    if (key.length === 0) {
      return { ok: false, error: "Tag key cannot be empty." };
    }
    if (codePointLength(key) > MAX_TAG_KEY_LENGTH) {
      return {
        ok: false,
        error: `Tag key "${Array.from(key).slice(0, 24).join("")}..." exceeds ${MAX_TAG_KEY_LENGTH} characters.`,
      };
    }
    if (codePointLength(val) > MAX_TAG_VALUE_LENGTH) {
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

export function objectTagsEqual(a?: S3ObjectTag[] | null, b?: S3ObjectTag[] | null): boolean {
  const norm = (list?: S3ObjectTag[] | null): Array<[string, string]> => {
    if (!Array.isArray(list)) return [];
    return list
      .map((t): [string, string] => [String(t.Key ?? ""), String(t.Value ?? "")])
      .sort(([ka, va], [kb, vb]) => (ka !== kb ? (ka < kb ? -1 : 1) : va < vb ? -1 : va > vb ? 1 : 0));
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

export type VerifiedObjectTagsOutcome =
  | { status: "ok"; tags: S3ObjectTag[] }
  | { status: "cancelled" }
  | { status: "unsupported"; reason: string }
  | { status: "stale"; reason: string; latestTags: S3ObjectTag[] }
  | { status: "invalid"; reason: string };

/**
 * Prevents stale full-TagSet overwrites on `PutObjectTagging` / `DeleteObjectTagging` by
 * re-reading `GetObjectTagging` before writing and aborting if another client modified tags.
 */
export async function executeVerifiedObjectTagsSave(params: {
  baselineTags: S3ObjectTag[];
  nextTags: S3ObjectTag[];
  signal?: AbortSignal;
  fetchLatestTags: (
    signal?: AbortSignal
  ) => Promise<{ unsupported: true } | { unsupported: false; tags: S3ObjectTag[] }>;
  saveTags: (
    tags: S3ObjectTag[]
  ) => Promise<{ unsupported: true } | { unsupported: false; tags: S3ObjectTag[] }>;
}): Promise<VerifiedObjectTagsOutcome> {
  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  const validated = normalizeObjectTagsInput(params.nextTags);
  if (!validated.ok) {
    return { status: "invalid", reason: validated.error };
  }

  let latest: { unsupported: true } | { unsupported: false; tags: S3ObjectTag[] };
  try {
    latest = await params.fetchLatestTags(params.signal);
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

  if (latest.unsupported) {
    return {
      status: "unsupported",
      reason: "Object tagging is not supported by this Garage server (requires Garage v3.0.0+).",
    };
  }

  if (!objectTagsEqual(latest.tags, params.baselineTags)) {
    return {
      status: "stale",
      reason:
        "Object tags were modified by another client before saving. Latest tags have been reloaded — please review and try again.",
      latestTags: latest.tags,
    };
  }

  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  const saved = await params.saveTags(validated.tags);
  if (saved.unsupported) {
    return {
      status: "unsupported",
      reason: "Object tagging is not supported by this Garage server (requires Garage v3.0.0+).",
    };
  }

  return { status: "ok", tags: saved.tags };
}
