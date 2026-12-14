import type {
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
