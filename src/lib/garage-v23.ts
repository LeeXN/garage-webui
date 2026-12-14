import type {
  BucketInfo,
  CorsRule,
  LifecycleFilter,
  LifecycleRule,
  WebsiteCondition,
  WebsiteRedirect,
  WebsiteRoutingRule,
} from "@/hooks/use-garage";

export const VALID_CORS_METHODS = ["GET", "PUT", "POST", "DELETE", "HEAD"] as const;

export function buildWebUploadCorsRule(origins: string[]): CorsRule {
  const cleanedOrigins = origins.map((o) => o.trim()).filter(Boolean);
  return {
    ID: "webui-upload",
    AllowedOrigin: cleanedOrigins.length > 0 ? cleanedOrigins : ["*"],
    AllowedMethod: [...VALID_CORS_METHODS],
    AllowedHeader: ["*"],
    ExposeHeader: ["ETag"],
    MaxAgeSeconds: 3000,
  };
}

export interface CorsRuleDraft {
  id?: string;
  allowedOrigins: string[];
  allowedMethods: string[];
  allowedHeaders?: string[];
  exposeHeaders?: string[];
  maxAgeSeconds?: number | null;
}

export function normalizeCorsRuleInput(draft: CorsRuleDraft): CorsRule {
  const origins = draft.allowedOrigins.map((s) => s.trim()).filter(Boolean);
  if (origins.length === 0) {
    throw new Error("At least one Allowed Origin is required (e.g. * or https://example.com)");
  }

  const methods = draft.allowedMethods
    .map((m) => m.trim().toUpperCase())
    .filter((m) => (VALID_CORS_METHODS as readonly string[]).includes(m));
  if (methods.length === 0) {
    throw new Error("At least one Allowed Method (GET, PUT, POST, DELETE, HEAD) is required");
  }

  const rule: CorsRule = {
    AllowedOrigin: Array.from(new Set(origins)),
    AllowedMethod: Array.from(new Set(methods)),
  };

  const trimmedId = draft.id?.trim();
  if (trimmedId) {
    rule.ID = trimmedId;
  }

  const allowedHeaders = (draft.allowedHeaders || []).map((h) => h.trim()).filter(Boolean);
  if (allowedHeaders.length > 0) {
    rule.AllowedHeader = Array.from(new Set(allowedHeaders));
  }

  const exposeHeaders = (draft.exposeHeaders || []).map((h) => h.trim()).filter(Boolean);
  if (exposeHeaders.length > 0) {
    rule.ExposeHeader = Array.from(new Set(exposeHeaders));
  }

  if (draft.maxAgeSeconds !== undefined && draft.maxAgeSeconds !== null && String(draft.maxAgeSeconds) !== "") {
    const n = Number(draft.maxAgeSeconds);
    if (!Number.isInteger(n) || n < 0) {
      throw new Error("MaxAgeSeconds must be a non-negative integer");
    }
    rule.MaxAgeSeconds = n;
  }

  return rule;
}

export interface LifecycleRuleDraft {
  id?: string;
  enabled: boolean;
  prefix?: string;
  objectSizeGreaterThan?: number | null;
  objectSizeLessThan?: number | null;
  expirationDays?: number | null;
  expirationDate?: string;
  abortIncompleteMpuDays?: number | null;
}

export function normalizeLifecycleRuleInput(draft: LifecycleRuleDraft): LifecycleRule {
  const rule: LifecycleRule = {
    Status: draft.enabled ? "Enabled" : "Disabled",
  };

  const trimmedId = draft.id?.trim();
  if (trimmedId) {
    rule.ID = trimmedId;
  }

  const filter: LifecycleFilter = {};
  const hasPrefix = typeof draft.prefix === "string" && draft.prefix.length > 0;
  if (hasPrefix) {
    filter.Prefix = draft.prefix;
  }

  const hasGt =
    draft.objectSizeGreaterThan !== undefined &&
    draft.objectSizeGreaterThan !== null &&
    String(draft.objectSizeGreaterThan) !== "";
  if (hasGt) {
    const gt = Number(draft.objectSizeGreaterThan);
    if (!Number.isInteger(gt) || gt < 0) {
      throw new Error("ObjectSizeGreaterThan must be a non-negative integer");
    }
    filter.ObjectSizeGreaterThan = gt;
  }

  const hasLt =
    draft.objectSizeLessThan !== undefined &&
    draft.objectSizeLessThan !== null &&
    String(draft.objectSizeLessThan) !== "";
  if (hasLt) {
    const lt = Number(draft.objectSizeLessThan);
    if (!Number.isInteger(lt) || lt <= 0) {
      throw new Error("ObjectSizeLessThan must be a positive integer");
    }
    filter.ObjectSizeLessThan = lt;
  }

  if (
    typeof filter.ObjectSizeGreaterThan === "number" &&
    typeof filter.ObjectSizeLessThan === "number" &&
    filter.ObjectSizeGreaterThan >= filter.ObjectSizeLessThan
  ) {
    throw new Error("ObjectSizeGreaterThan must be smaller than ObjectSizeLessThan");
  }

  // S3 / Garage lifecycle rules with multiple predicates use Filter.And
  const predicateCount = [hasPrefix, hasGt, hasLt].filter(Boolean).length;
  if (predicateCount > 1) {
    rule.Filter = { And: filter };
  } else if (predicateCount === 1) {
    rule.Filter = filter;
  } else {
    // Empty filter applies rule to all objects in bucket
    rule.Filter = {};
  }

  let hasAction = false;

  const hasExpDays =
    draft.expirationDays !== undefined &&
    draft.expirationDays !== null &&
    String(draft.expirationDays) !== "";
  const trimmedExpDate = draft.expirationDate?.trim();
  if (hasExpDays && trimmedExpDate) {
    throw new Error("Specify either Expiration Days or Expiration Date, not both");
  }
  if (hasExpDays) {
    const days = Number(draft.expirationDays);
    if (!Number.isInteger(days) || days <= 0) {
      throw new Error("Expiration Days must be a positive integer");
    }
    rule.Expiration = { Days: days };
    hasAction = true;
  } else if (trimmedExpDate) {
    // Normalize YYYY-MM-DD to RFC3339 midnight UTC if user entered a date string
    const normalizedDate = /^\d{4}-\d{2}-\d{2}$/.test(trimmedExpDate)
      ? `${trimmedExpDate}T00:00:00Z`
      : trimmedExpDate;
    if (Number.isNaN(Date.parse(normalizedDate))) {
      throw new Error("Expiration Date must be a valid ISO 8601 date (e.g. 2027-01-01)");
    }
    rule.Expiration = { Date: normalizedDate };
    hasAction = true;
  }

  const hasAbortDays =
    draft.abortIncompleteMpuDays !== undefined &&
    draft.abortIncompleteMpuDays !== null &&
    String(draft.abortIncompleteMpuDays) !== "";
  if (hasAbortDays) {
    const abortDays = Number(draft.abortIncompleteMpuDays);
    if (!Number.isInteger(abortDays) || abortDays <= 0) {
      throw new Error("Abort Incomplete Multipart Upload Days must be a positive integer");
    }
    rule.AbortIncompleteMultipartUpload = { DaysAfterInitiation: abortDays };
    hasAction = true;
  }

  if (!hasAction) {
    throw new Error("Lifecycle rule must specify at least Expiration or Abort Incomplete Multipart Upload");
  }

  return rule;
}

export interface WebsiteRoutingRuleDraft {
  keyPrefixEquals?: string;
  httpErrorCodeReturnedEquals?: number | null;
  protocol?: string;
  hostName?: string;
  replaceKeyPrefixWith?: string;
  replaceKeyWith?: string;
  httpRedirectCode?: number | null;
}

export function normalizeWebsiteRoutingRuleInput(draft: WebsiteRoutingRuleDraft): WebsiteRoutingRule {
  const condition: WebsiteCondition = {};
  const trimmedPrefix = draft.keyPrefixEquals?.trim();
  if (trimmedPrefix) {
    condition.KeyPrefixEquals = trimmedPrefix;
  }
  if (
    draft.httpErrorCodeReturnedEquals !== undefined &&
    draft.httpErrorCodeReturnedEquals !== null &&
    String(draft.httpErrorCodeReturnedEquals) !== ""
  ) {
    const code = Number(draft.httpErrorCodeReturnedEquals);
    if (!Number.isInteger(code) || code < 400 || code > 599) {
      throw new Error("HTTP Error Code condition must be an integer between 400 and 599");
    }
    condition.HttpErrorCodeReturnedEquals = code;
  }

  const redirect: WebsiteRedirect = {};
  const trimmedProto = draft.protocol?.trim().toLowerCase();
  if (trimmedProto) {
    if (trimmedProto !== "http" && trimmedProto !== "https") {
      throw new Error("Redirect Protocol must be http or https");
    }
    redirect.Protocol = trimmedProto;
  }
  const trimmedHost = draft.hostName?.trim();
  if (trimmedHost) {
    redirect.HostName = trimmedHost;
  }
  const hasReplacePrefix = typeof draft.replaceKeyPrefixWith === "string" && draft.replaceKeyPrefixWith.length > 0;
  const hasReplaceKey = typeof draft.replaceKeyWith === "string" && draft.replaceKeyWith.length > 0;
  if (hasReplacePrefix && hasReplaceKey) {
    throw new Error("Specify either ReplaceKeyPrefixWith or ReplaceKeyWith, not both");
  }
  if (hasReplacePrefix) {
    redirect.ReplaceKeyPrefixWith = draft.replaceKeyPrefixWith;
  }
  if (hasReplaceKey) {
    redirect.ReplaceKeyWith = draft.replaceKeyWith;
  }
  if (
    draft.httpRedirectCode !== undefined &&
    draft.httpRedirectCode !== null &&
    String(draft.httpRedirectCode) !== ""
  ) {
    const rCode = Number(draft.httpRedirectCode);
    if (!Number.isInteger(rCode) || rCode < 300 || rCode > 399) {
      throw new Error("HTTP Redirect Code must be an integer between 300 and 399");
    }
    redirect.HttpRedirectCode = rCode;
  }

  if (Object.keys(redirect).length === 0) {
    throw new Error("Routing rule Redirect must specify at least one target field");
  }

  const rule: WebsiteRoutingRule = { Redirect: redirect };
  if (Object.keys(condition).length > 0) {
    rule.Condition = condition;
  }
  return rule;
}

export function describeLifecycleFilter(filter?: LifecycleFilter | null): string {
  if (!filter) return "All objects";
  const f = filter.And ?? filter;
  const parts: string[] = [];
  if (f.Prefix) parts.push(`prefix="${f.Prefix}"`);
  if (typeof f.ObjectSizeGreaterThan === "number") parts.push(`size > ${f.ObjectSizeGreaterThan} B`);
  if (typeof f.ObjectSizeLessThan === "number") parts.push(`size < ${f.ObjectSizeLessThan} B`);
  return parts.length > 0 ? parts.join(" & ") : "All objects";
}

export function isAllObjectsLifecycleFilter(filter?: LifecycleFilter | null): boolean {
  if (!filter) return true;
  const f = filter.And ?? filter;
  const hasPrefix = typeof f.Prefix === "string" && f.Prefix.length > 0;
  const hasGt = typeof f.ObjectSizeGreaterThan === "number";
  const hasLt = typeof f.ObjectSizeLessThan === "number";
  return !hasPrefix && !hasGt && !hasLt;
}

export function isEnabledExpirationLifecycleRule(rule: LifecycleRule): boolean {
  if (rule.Status !== "Enabled") return false;
  if (!rule.Expiration) return false;
  return (
    typeof rule.Expiration.Days === "number" ||
    (typeof rule.Expiration.Date === "string" && rule.Expiration.Date.trim().length > 0)
  );
}

// --- Version & API Capability Detection (P2) ---

export interface ParsedGarageVersion {
  major: number;
  minor: number;
  patch: number;
}

export function parseGarageVersion(version?: string | null): ParsedGarageVersion | null {
  if (!version) return null;
  const match = String(version).trim().match(/^v?(\d+)\.(\d+)\.(\d+)/i);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function isGarageVersionAtLeast(
  version: string | null | undefined,
  minMajor: number,
  minMinor: number
): boolean {
  const parsed = parseGarageVersion(version);
  if (!parsed) return false;
  if (parsed.major !== minMajor) return parsed.major > minMajor;
  return parsed.minor >= minMinor;
}

export function isGarageV21OrV22(version?: string | null): boolean {
  const parsed = parseGarageVersion(version);
  if (!parsed) return false;
  return parsed.major === 2 && (parsed.minor === 1 || parsed.minor === 2);
}

/**
 * Matches Garage v2.3.x – v2.x and v3.x Admin API v2 line (Admin CORS, Lifecycle,
 * Website Routing Rules, and structured cluster/node statistics).
 */
export function isGarageV23Line(version?: string | null): boolean {
  const parsed = parseGarageVersion(version);
  if (!parsed) return false;
  return (parsed.major === 3 && parsed.minor === 0) || (parsed.major === 2 && parsed.minor >= 3);
}

export interface GarageAdminCapabilities {
  supportsAdminCors: boolean;
  supportsAdminLifecycle: boolean;
  supportsWebsiteRoutingRules: boolean;
  supportsStructuredStats: boolean;
  supportsAnonymousAccess: boolean;
  supportsBucketTags: boolean;
  websitePreservesConfigOnDisable: boolean;
  knownVersion: string | null;
}

/**
 * Determines Admin API v2.3+ / v3.0+ capability using the responding Admin API node's version
 * (`GetNodeInfo?node=self`) as the authoritative source. Only falls back to bucket response
 * fields when `selfNodeVersion` is unavailable.
 */
export function detectGarageAdminCapabilities(params: {
  selfNodeVersion?: string | null;
  bucket?: BucketInfo | null;
}): GarageAdminCapabilities {
  const trimmedSelf =
    typeof params.selfNodeVersion === "string" ? params.selfNodeVersion.trim() : "";
  const parsedSelf = parseGarageVersion(trimmedSelf);

  if (parsedSelf) {
    const v23 = isGarageV23Line(trimmedSelf);
    const v30 = parsedSelf.major === 3 && parsedSelf.minor === 0;
    return {
      supportsAdminCors: v23,
      supportsAdminLifecycle: v23,
      supportsWebsiteRoutingRules: v23,
      supportsStructuredStats: v23,
      supportsAnonymousAccess: v30,
      supportsBucketTags: v30,
      websitePreservesConfigOnDisable: v30,
      knownVersion: trimmedSelf,
    };
  }

  // Fallback only when self node version could not be retrieved
  const bucketHasV3Fields =
    params.bucket != null &&
    ("anonymousAccess" in params.bucket ||
      "tags" in params.bucket ||
      (typeof params.bucket.websiteAccess === "object" && params.bucket.websiteAccess !== null));
  const bucketHasV23Fields =
    bucketHasV3Fields ||
    (params.bucket != null &&
      ("corsRules" in params.bucket || "lifecycleRules" in params.bucket));

  return {
    supportsAdminCors: bucketHasV23Fields,
    supportsAdminLifecycle: bucketHasV23Fields,
    supportsWebsiteRoutingRules: bucketHasV23Fields,
    supportsStructuredStats: false,
    supportsAnonymousAccess: bucketHasV3Fields,
    supportsBucketTags: bucketHasV3Fields,
    websitePreservesConfigOnDisable: bucketHasV3Fields,
    knownVersion: null,
  };
}

/**
 * Verifies that a bucket's current server-side lifecycle rules still match the baseline
 * snapshot captured when the confirmation modal was opened, preventing stale full-array
 * overwrites (e.g. re-enabling a deletion rule another admin just disabled).
 */
export function validateLifecycleSnapshotBeforeConfirm(params: {
  expectedBucketId: string;
  latestBucket: BucketInfo | null | undefined;
  baselineRules: LifecycleRule[];
}): { ok: true } | { ok: false; reason: string } {
  if (!params.latestBucket || params.latestBucket.id !== params.expectedBucketId) {
    return {
      ok: false,
      reason: "Unable to verify current bucket lifecycle configuration before applying changes.",
    };
  }
  if (!lifecycleRulesEqual(params.latestBucket.lifecycleRules, params.baselineRules)) {
    return {
      ok: false,
      reason:
        "Lifecycle rules were modified by another session before saving. Latest rules have been reloaded — please review and try again.",
    };
  }
  return { ok: true };
}

export type VerifiedLifecycleSaveOutcome =
  | { status: "ok"; updated: BucketInfo }
  | { status: "cancelled" }
  | { status: "stale"; reason: string; latestBucket?: BucketInfo }
  | { status: "unapplied"; reason: string; updated?: BucketInfo };

/**
 * Shared verified Lifecycle write pipeline used by ALL lifecycle mutations (enable, disable,
 * add, delete). Re-fetches latest bucket rules before writing, aborts cleanly without sending
 * UpdateBucket if cancelled during verification, verifies physical bucketId & baseline snapshot,
 * and deep-checks the returned rules.
 */
export async function executeVerifiedLifecycleSave(params: {
  bucketId: string;
  baselineRules: LifecycleRule[];
  nextRules: LifecycleRule[];
  signal?: AbortSignal;
  fetchLatestBucket: (bucketId: string, signal?: AbortSignal) => Promise<BucketInfo>;
  updateBucketLifecycle: (bucketId: string, rules: LifecycleRule[]) => Promise<BucketInfo>;
}): Promise<VerifiedLifecycleSaveOutcome> {
  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  let latestBucket: BucketInfo;
  try {
    latestBucket = await params.fetchLatestBucket(params.bucketId, params.signal);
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

  const check = validateLifecycleSnapshotBeforeConfirm({
    expectedBucketId: params.bucketId,
    latestBucket,
    baselineRules: params.baselineRules,
  });
  if (!check.ok) {
    return { status: "stale", reason: check.reason, latestBucket };
  }

  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  const updated = await params.updateBucketLifecycle(params.bucketId, params.nextRules);
  if (!lifecycleRulesEqual(updated?.lifecycleRules, params.nextRules)) {
    return {
      status: "unapplied",
      reason:
        "Garage did not apply the requested Lifecycle rule changes (verify Garage v2.3.0+ support and refresh).",
      updated,
    };
  }

  return { status: "ok", updated };
}

// --- Normalized Deep-Equality Verification Helpers (P1-4) ---

function normStrList(list?: string[] | null): string[] {
  if (!Array.isArray(list)) return [];
  return list.map((s) => String(s));
}

function canonicalizeCorsRule(rule: CorsRule) {
  return {
    ID: rule.ID ? String(rule.ID) : null,
    AllowedOrigin: normStrList(rule.AllowedOrigin),
    AllowedMethod: normStrList(rule.AllowedMethod).map((m) => m.toUpperCase()),
    AllowedHeader: normStrList(rule.AllowedHeader),
    ExposeHeader: normStrList(rule.ExposeHeader),
    MaxAgeSeconds: typeof rule.MaxAgeSeconds === "number" ? rule.MaxAgeSeconds : null,
  };
}

export function corsRulesEqual(
  actual: CorsRule[] | null | undefined,
  expected: CorsRule[]
): boolean {
  const actualArr = Array.isArray(actual) ? actual : [];
  if (actualArr.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (
      JSON.stringify(canonicalizeCorsRule(actualArr[i])) !==
      JSON.stringify(canonicalizeCorsRule(expected[i]))
    ) {
      return false;
    }
  }
  return true;
}

function canonicalizeLifecycleFilter(filter?: LifecycleFilter | null) {
  if (!filter) {
    return { Prefix: null, ObjectSizeGreaterThan: null, ObjectSizeLessThan: null };
  }
  const f = filter.And ?? filter;
  return {
    Prefix: typeof f.Prefix === "string" && f.Prefix.length > 0 ? f.Prefix : null,
    ObjectSizeGreaterThan:
      typeof f.ObjectSizeGreaterThan === "number" ? f.ObjectSizeGreaterThan : null,
    ObjectSizeLessThan:
      typeof f.ObjectSizeLessThan === "number" ? f.ObjectSizeLessThan : null,
  };
}

function canonicalizeIsoDate(dateStr?: string | null): number | null {
  if (!dateStr) return null;
  const parsed = Date.parse(dateStr);
  return Number.isNaN(parsed) ? null : parsed;
}

function canonicalizeLifecycleRule(rule: LifecycleRule) {
  return {
    ID: rule.ID ? String(rule.ID) : null,
    Status: String(rule.Status),
    Filter: canonicalizeLifecycleFilter(rule.Filter),
    Expiration: rule.Expiration
      ? {
          Days: typeof rule.Expiration.Days === "number" ? rule.Expiration.Days : null,
          Date: canonicalizeIsoDate(rule.Expiration.Date),
        }
      : null,
    AbortIncompleteMultipartUpload: rule.AbortIncompleteMultipartUpload
      ? {
          DaysAfterInitiation: Number(rule.AbortIncompleteMultipartUpload.DaysAfterInitiation),
        }
      : null,
  };
}

export function lifecycleRulesEqual(
  actual: LifecycleRule[] | null | undefined,
  expected: LifecycleRule[]
): boolean {
  const actualArr = Array.isArray(actual) ? actual : [];
  if (actualArr.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (
      JSON.stringify(canonicalizeLifecycleRule(actualArr[i])) !==
      JSON.stringify(canonicalizeLifecycleRule(expected[i]))
    ) {
      return false;
    }
  }
  return true;
}

function canonicalizeWebsiteRoutingRule(rule: WebsiteRoutingRule) {
  const condPrefix = rule.Condition?.KeyPrefixEquals || null;
  const condErr =
    typeof rule.Condition?.HttpErrorCodeReturnedEquals === "number"
      ? rule.Condition.HttpErrorCodeReturnedEquals
      : null;
  return {
    Condition: condPrefix || condErr !== null ? { KeyPrefixEquals: condPrefix, HttpErrorCodeReturnedEquals: condErr } : null,
    Redirect: {
      HostName: rule.Redirect?.HostName || null,
      Protocol: rule.Redirect?.Protocol ? rule.Redirect.Protocol.toLowerCase() : null,
      ReplaceKeyPrefixWith: rule.Redirect?.ReplaceKeyPrefixWith || null,
      ReplaceKeyWith: rule.Redirect?.ReplaceKeyWith || null,
      HttpRedirectCode:
        typeof rule.Redirect?.HttpRedirectCode === "number" ? rule.Redirect.HttpRedirectCode : null,
    },
  };
}

export function websiteRoutingRulesEqual(
  actual: WebsiteRoutingRule[] | null | undefined,
  expected: WebsiteRoutingRule[]
): boolean {
  const actualArr = Array.isArray(actual) ? actual : [];
  if (actualArr.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (
      JSON.stringify(canonicalizeWebsiteRoutingRule(actualArr[i])) !==
      JSON.stringify(canonicalizeWebsiteRoutingRule(expected[i]))
    ) {
      return false;
    }
  }
  return true;
}

// --- S3 CORS Non-Destructive Merge Helper (P1-2) ---

export interface S3CorsRuleLike {
  ID?: string;
  AllowedHeaders?: string[];
  AllowedMethods: string[];
  AllowedOrigins: string[];
  ExposeHeaders?: string[];
  MaxAgeSeconds?: number;
}

/**
 * Merges the WebUI upload CORS rule into existing S3 CORS rules without overwriting
 * unrelated or unnamed application rules. Only rules explicitly carrying `ID === "webui-upload"`
 * are replaced; legacy unnamed rules are preserved untouched.
 */
export function mergeS3WebUploadCorsRules(
  existingRules: Partial<S3CorsRuleLike>[] | null | undefined,
  origins: string[]
): S3CorsRuleLike[] {
  const cleanedOrigins = origins.map((o) => o.trim()).filter(Boolean);
  const preserved: S3CorsRuleLike[] = (Array.isArray(existingRules) ? existingRules : [])
    .filter((r) => r.ID !== "webui-upload")
    .map((r) => ({
      ...r,
      AllowedMethods: Array.isArray(r.AllowedMethods) ? r.AllowedMethods : [],
      AllowedOrigins: Array.isArray(r.AllowedOrigins) ? r.AllowedOrigins : [],
    }));
  const webUploadRule: S3CorsRuleLike = {
    ID: "webui-upload",
    AllowedHeaders: ["*"],
    AllowedMethods: [...VALID_CORS_METHODS],
    AllowedOrigins: cleanedOrigins.length > 0 ? cleanedOrigins : ["*"],
    ExposeHeaders: ["ETag"],
    MaxAgeSeconds: 3000,
  };
  return [...preserved, webUploadRule];
}
