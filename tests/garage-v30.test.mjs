import test from "node:test";
import assert from "node:assert/strict";
import {
  ANONYMOUS_WILDCARD,
  MAX_BUCKET_TAGS_ADMIN,
  MAX_BUCKET_TAGS_S3,
  MAX_OBJECT_TAGS,
  SUPPORTED_ANONYMOUS_OPERATIONS,
  anonymousAccessEqual,
  assessAnonymousAccessRisk,
  bucketTagsEqual,
  buildDisableWebsitePayload,
  classifyAnonymousOperation,
  codePointLength,
  executeVerifiedAnonymousAccessSave,
  executeVerifiedBucketTagsSave,
  executeVerifiedObjectTagsSave,
  isBucketWebsiteEnabled,
  isGarageV3Line,
  isSupportedAnonymousOperation,
  normalizeAnonymousOperations,
  normalizeBucketTagsMap,
  normalizeBucketWebsite,
  normalizeObjectTagsInput,
  objectTagsEqual,
  partitionAnonymousOperations,
  verifyWebsiteDisableResult,
  verifyWebsiteUpdateResult,
  willTriggerBeta1NullErrorDocumentQuirk,
} from "../src/lib/garage-v30.ts";
import { websiteRoutingRulesEqual } from "../src/lib/garage-v23.ts";

test("P2-2: isGarageV3Line scopes strictly to verified v3.0.x and does NOT assume v3.1+ or v4.0+ compatibility", () => {
  assert.equal(isGarageV3Line("v3.0.0-beta1"), true);
  assert.equal(isGarageV3Line("v3.0.0"), true);
  assert.equal(isGarageV3Line("3.0.2"), true);
  assert.equal(isGarageV3Line("v3.1.0"), false);
  assert.equal(isGarageV3Line("v4.0.0"), false);
  assert.equal(isGarageV3Line("v2.6.0"), false);
  assert.equal(isGarageV3Line("v2.1.0"), false);
  assert.equal(isGarageV3Line(null), false);
  assert.equal(isGarageV3Line(undefined), false);
  assert.equal(isGarageV3Line("invalid"), false);
});

test("isBucketWebsiteEnabled & normalizeBucketWebsite handle BOTH v2.x boolean+websiteConfig AND v3.0+ object format", () => {
  assert.equal(isBucketWebsiteEnabled({ websiteAccess: false }), false);
  assert.deepEqual(normalizeBucketWebsite({ websiteAccess: false, websiteConfig: null }), {
    enabled: false,
    indexDocument: null,
    errorDocument: null,
    routingRules: [],
    isV3Schema: false,
  });

  const v2Bucket = {
    websiteAccess: true,
    websiteConfig: {
      indexDocument: "index.html",
      errorDocument: "404.html",
      routingRules: [
        {
          Condition: { KeyPrefixEquals: "old/" },
          Redirect: { ReplaceKeyPrefixWith: "new/", HttpRedirectCode: 301 },
        },
      ],
    },
  };
  assert.equal(isBucketWebsiteEnabled(v2Bucket), true);
  assert.deepEqual(normalizeBucketWebsite(v2Bucket), {
    enabled: true,
    indexDocument: "index.html",
    errorDocument: "404.html",
    routingRules: v2Bucket.websiteConfig.routingRules,
    isV3Schema: false,
  });

  // v3.0+ DISABLED object MUST NOT be treated as truthy
  const v3Disabled = {
    websiteAccess: {
      enabled: false,
      indexDocument: "index.html",
      errorDocument: "error.html",
      routingRules: [
        {
          Condition: { KeyPrefixEquals: "docs/" },
          Redirect: { ReplaceKeyPrefixWith: "guide/" },
        },
      ],
    },
  };
  assert.equal(isBucketWebsiteEnabled(v3Disabled), false);
  assert.deepEqual(normalizeBucketWebsite(v3Disabled), {
    enabled: false,
    indexDocument: "index.html",
    errorDocument: "error.html",
    routingRules: v3Disabled.websiteAccess.routingRules,
    isV3Schema: true,
  });
});

test("P1-2: buildDisableWebsitePayload & verifyWebsiteDisableResult guard against Garage v3.0.0-beta1 errorDocument bug", () => {
  const beforeWithError = normalizeBucketWebsite({
    websiteAccess: {
      enabled: true,
      indexDocument: "index.html",
      errorDocument: "404.html",
      routingRules: [],
    },
  });

  // On v3.0+, explicitly forward indexDocument & non-null errorDocument so beta1 bucket.rs:352 does NOT overwrite 404.html with index.html!
  assert.deepEqual(buildDisableWebsitePayload(beforeWithError, true), {
    enabled: false,
    indexDocument: "index.html",
    errorDocument: "404.html",
  });
  // On v2.x, keep minimal { enabled: false }
  assert.deepEqual(buildDisableWebsitePayload(beforeWithError, false), { enabled: false });

  // Verified preserved
  const afterPreserved = normalizeBucketWebsite({
    websiteAccess: {
      enabled: false,
      indexDocument: "index.html",
      errorDocument: "404.html",
      routingRules: [],
    },
  });
  assert.equal(
    verifyWebsiteDisableResult({
      before: beforeWithError,
      after: afterPreserved,
      preservesConfigOnDisable: true,
      routingRulesEqual: websiteRoutingRulesEqual,
    }).status,
    "ok"
  );

  // When errorDocument was previously null and beta1 defaulted it to indexDocument -> surface beta1_error_doc_quirk warning!
  const beforeNoError = normalizeBucketWebsite({
    websiteAccess: {
      enabled: true,
      indexDocument: "index.html",
      errorDocument: null,
      routingRules: [],
    },
  });
  const afterBeta1Quirk = normalizeBucketWebsite({
    websiteAccess: {
      enabled: false,
      indexDocument: "index.html",
      errorDocument: "index.html",
      routingRules: [],
    },
  });
  const quirkRes = verifyWebsiteDisableResult({
    before: beforeNoError,
    after: afterBeta1Quirk,
    preservesConfigOnDisable: true,
    routingRulesEqual: websiteRoutingRulesEqual,
  });
  assert.equal(quirkRes.status, "beta1_error_doc_quirk");
  assert.match(quirkRes.message, /beta1/i);

  // If 404.html was unexpectedly mutated to index.html -> config_changed warning (never falsely report ok!)
  const afterClobbered = normalizeBucketWebsite({
    websiteAccess: {
      enabled: false,
      indexDocument: "index.html",
      errorDocument: "index.html",
      routingRules: [],
    },
  });
  assert.equal(
    verifyWebsiteDisableResult({
      before: beforeWithError,
      after: afterClobbered,
      preservesConfigOnDisable: true,
      routingRulesEqual: websiteRoutingRulesEqual,
    }).status,
    "config_changed"
  );
});

test("Round-2 P1: Unified verifyWebsiteUpdateResult & willTriggerBeta1NullErrorDocumentQuirk cover ALL 4 Website write paths", () => {
  const beforeNoError = normalizeBucketWebsite({
    websiteAccess: {
      enabled: true,
      indexDocument: "index.html",
      errorDocument: null,
      routingRules: [],
    },
  });
  const beforeDisabledNoError = normalizeBucketWebsite({
    websiteAccess: {
      enabled: false,
      indexDocument: "index.html",
      errorDocument: null,
      routingRules: [],
    },
  });

  // Proactive quirk detection
  assert.equal(willTriggerBeta1NullErrorDocumentQuirk(beforeNoError, null, true), true);
  assert.equal(willTriggerBeta1NullErrorDocumentQuirk(beforeNoError, "404.html", true), false);
  assert.equal(willTriggerBeta1NullErrorDocumentQuirk(beforeNoError, null, false), false);

  // Path 1: Enable Website when preserved indexDocument exists and errorDocument is null -> detects beta1 quirk!
  const afterEnableQuirk = normalizeBucketWebsite({
    websiteAccess: {
      enabled: true,
      indexDocument: "index.html",
      errorDocument: "index.html",
      routingRules: [],
    },
  });
  assert.equal(
    verifyWebsiteUpdateResult({
      actionLabel: "Website access enabled",
      successMessage: "Website access enabled",
      before: beforeDisabledNoError,
      expected: { enabled: true, indexDocument: "index.html", errorDocument: null },
      after: afterEnableQuirk,
      preservesConfigOnDisable: true,
      routingRulesEqual: websiteRoutingRulesEqual,
    }).status,
    "beta1_error_doc_quirk"
  );

  // Path 2: Save Documents simultaneously renaming indexDocument (index.html -> home.html) AND clearing errorDocument ->
  // Upstream beta1 bucket.rs:352 falls back to OLD indexDocument ("index.html"), NOT new "home.html"!
  const afterRenameAndClear = normalizeBucketWebsite({
    websiteAccess: {
      enabled: true,
      indexDocument: "home.html",
      errorDocument: "index.html", // old indexDocument!
      routingRules: [],
    },
  });
  const docRes = verifyWebsiteUpdateResult({
    actionLabel: "Website documents saved",
    successMessage: "Website documents saved",
    before: beforeNoError,
    expected: { enabled: true, indexDocument: "home.html", errorDocument: null },
    after: afterRenameAndClear,
    preservesConfigOnDisable: true,
    routingRulesEqual: websiteRoutingRulesEqual,
  });
  assert.equal(docRes.status, "beta1_error_doc_quirk");
  assert.match(docRes.message, /index\.html/);

  // Path 3: Add Routing Rule when errorDocument is null -> beta1 silently sets errorDocument=index.html -> MUST NOT report ok!
  const newRule = {
    Condition: { KeyPrefixEquals: "old/" },
    Redirect: { ReplaceKeyPrefixWith: "new/", HttpRedirectCode: 301 },
  };
  const afterRoutingQuirk = normalizeBucketWebsite({
    websiteAccess: {
      enabled: true,
      indexDocument: "index.html",
      errorDocument: "index.html",
      routingRules: [newRule],
    },
  });
  const routingRes = verifyWebsiteUpdateResult({
    actionLabel: "Website routing rule added",
    successMessage: "Website routing rule added",
    before: beforeNoError,
    expected: { enabled: true, indexDocument: "index.html", errorDocument: null, routingRules: [newRule] },
    after: afterRoutingQuirk,
    preservesConfigOnDisable: true,
    routingRulesEqual: websiteRoutingRulesEqual,
  });
  assert.equal(routingRes.status, "beta1_error_doc_quirk");

  // Path 4: Add Routing Rule when errorDocument is explicitly set ("404.html") -> preserved -> ok!
  const beforeWith404 = normalizeBucketWebsite({
    websiteAccess: {
      enabled: true,
      indexDocument: "index.html",
      errorDocument: "404.html",
      routingRules: [],
    },
  });
  const afterRoutingOk = normalizeBucketWebsite({
    websiteAccess: {
      enabled: true,
      indexDocument: "index.html",
      errorDocument: "404.html",
      routingRules: [newRule],
    },
  });
  assert.equal(
    verifyWebsiteUpdateResult({
      actionLabel: "Website routing rule added",
      successMessage: "Website routing rule added",
      before: beforeWith404,
      expected: { enabled: true, indexDocument: "index.html", errorDocument: "404.html", routingRules: [newRule] },
      after: afterRoutingOk,
      preservesConfigOnDisable: true,
      routingRulesEqual: websiteRoutingRulesEqual,
    }).status,
    "ok"
  );
});

test("P1-1: Anonymous Access matches exact Garage v3.0.0-beta1 ctx.anon whitelist, blocks new ineffective ops, preserves CLI-configured inactive ops", () => {
  // Exact 6 anonymous-executable read endpoints in Garage v3.0.0-beta1 api_server.rs:214-315
  assert.deepEqual([...SUPPORTED_ANONYMOUS_OPERATIONS], [
    "GetObject",
    "HeadObject",
    "GetObjectTagging",
    "ListObjectsV2",
    "ListObjects",
    "ListParts",
  ]);

  assert.equal(isSupportedAnonymousOperation("GetObject"), true);
  assert.equal(isSupportedAnonymousOperation("GetObjectTagging"), true);
  assert.equal(isSupportedAnonymousOperation(ANONYMOUS_WILDCARD), true);
  // HeadBucket, GetBucketAcl, PutObject, DeleteObject, PutBucketLifecycle are NOT executable anonymously in beta1!
  assert.equal(isSupportedAnonymousOperation("HeadBucket"), false);
  assert.equal(isSupportedAnonymousOperation("GetBucketAcl"), false);
  assert.equal(isSupportedAnonymousOperation("PutObject"), false);
  assert.equal(isSupportedAnonymousOperation("DeleteObject"), false);
  assert.equal(isSupportedAnonymousOperation("PutBucketLifecycleConfiguration"), false);

  assert.equal(classifyAnonymousOperation("*"), "wildcard");
  assert.equal(classifyAnonymousOperation("GetObject"), "read");
  assert.equal(classifyAnonymousOperation("PutObject"), "inactive");
  assert.equal(classifyAnonymousOperation("HeadBucket"), "inactive");
  assert.equal(classifyAnonymousOperation("NotARealOp"), "unknown");

  // Sorting & deduplication
  assert.deepEqual(normalizeAnonymousOperations(["ListObjectsV2", "GetObject", "GetObject"]), [
    "GetObject",
    "ListObjectsV2",
  ]);
  // Newly adding PutObject or HeadBucket MUST be rejected
  assert.throws(() => normalizeAnonymousOperations(["GetObject", "PutObject"]), /cannot execute anonymously/);
  assert.throws(() => normalizeAnonymousOperations(["HeadBucket"]), /cannot execute anonymously/);
  assert.throws(() => normalizeAnonymousOperations(["FakeOperation"]), /Unsupported S3 operation/);

  // Pre-existing CLI-configured inactive ops (including future/unknown op names!) CAN be preserved or explicitly removed
  assert.deepEqual(
    normalizeAnonymousOperations(["GetObject", "HeadBucket", "FutureS3Op"], ["HeadBucket", "PutObject", "FutureS3Op"]),
    ["FutureS3Op", "GetObject", "HeadBucket"]
  );
  assert.deepEqual(
    partitionAnonymousOperations(["GetObject", "HeadBucket", "PutObject"]),
    { active: ["GetObject"], inactive: ["HeadBucket", "PutObject"] }
  );

  // Risk assessment reflects read-only beta1 semantics
  assert.equal(assessAnonymousAccessRisk([]).level, "none");
  assert.equal(assessAnonymousAccessRisk(["HeadBucket", "PutObject"]).level, "inactive_only");
  assert.equal(assessAnonymousAccessRisk(["GetObject", "HeadObject"]).level, "read");
  assert.equal(assessAnonymousAccessRisk(["GetObject", "HeadObject"]).requiresExplicitCheckbox, false);
  const wc = assessAnonymousAccessRisk(["*"]);
  assert.equal(wc.level, "wildcard");
  assert.equal(wc.requiresExplicitCheckbox, true);
  assert.match(wc.summary, /Write and owner operations remain blocked/i);

  assert.equal(anonymousAccessEqual(null, { allowedOperations: [] }), true);
  assert.equal(
    anonymousAccessEqual(
      { allowedOperations: ["ListObjectsV2", "GetObject"] },
      { allowedOperations: ["GetObject", "ListObjectsV2"] }
    ),
    true
  );
});

test("executeVerifiedAnonymousAccessSave guards against stale edits, cancellation, mismatch, and silent no-ops", async () => {
  const bucketId = "a".repeat(64);
  const makeBucket = (ops, id = bucketId) => ({
    id,
    anonymousAccess: ops ? { allowedOperations: ops } : null,
  });

  let updateCalls = 0;
  const ok = await executeVerifiedAnonymousAccessSave({
    expectedBucketId: bucketId,
    baselineOperations: ["PutObject"], // pre-existing CLI inactive op
    nextOperations: ["GetObject", "PutObject"],
    fetchLatestBucket: async () => makeBucket(["PutObject"]),
    updateBucketAnonymousAccess: async (id, anon) => {
      updateCalls += 1;
      assert.equal(id, bucketId);
      assert.deepEqual(anon, { allowedOperations: ["GetObject", "PutObject"] });
      return makeBucket(anon.allowedOperations);
    },
  });
  assert.equal(ok.status, "ok");
  assert.equal(updateCalls, 1);

  updateCalls = 0;
  const stale = await executeVerifiedAnonymousAccessSave({
    expectedBucketId: bucketId,
    baselineOperations: [],
    nextOperations: ["GetObject"],
    fetchLatestBucket: async () => makeBucket(["ListObjectsV2"]),
    updateBucketAnonymousAccess: async () => {
      updateCalls += 1;
      return makeBucket(["GetObject"]);
    },
  });
  assert.equal(stale.status, "stale");
  assert.equal(updateCalls, 0);

  const ac = new AbortController();
  const cancelledPromise = executeVerifiedAnonymousAccessSave({
    expectedBucketId: bucketId,
    baselineOperations: [],
    nextOperations: ["GetObject"],
    signal: ac.signal,
    fetchLatestBucket: (signal) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const e = new Error("Aborted");
          e.name = "AbortError";
          reject(e);
        });
        setTimeout(() => resolve(makeBucket([])), 500);
      }),
    updateBucketAnonymousAccess: async () => {
      updateCalls += 1;
      return makeBucket(["GetObject"]);
    },
  });
  ac.abort();
  assert.equal((await cancelledPromise).status, "cancelled");
  assert.equal(updateCalls, 0);

  const notApplied = await executeVerifiedAnonymousAccessSave({
    expectedBucketId: bucketId,
    baselineOperations: [],
    nextOperations: ["GetObject"],
    fetchLatestBucket: async () => makeBucket(null),
    updateBucketAnonymousAccess: async () => makeBucket(null),
  });
  assert.equal(notApplied.status, "not_applied");
});

test("P2-1, P2-4, P2-5: Bucket tags preserve exact keys, use Unicode code-point counts, and are prototype-safe", async () => {
  assert.equal(MAX_BUCKET_TAGS_S3, 10);
  assert.equal(MAX_BUCKET_TAGS_ADMIN, 50);

  // Unicode code point counting: 128 emojis (256 UTF-16 code units) MUST pass; 129 emojis MUST fail!
  const emoji128 = "😀".repeat(128);
  const emoji129 = "😀".repeat(129);
  assert.equal(emoji128.length, 256);
  assert.equal(codePointLength(emoji128), 128);
  assert.equal(normalizeBucketTagsMap({ [emoji128]: "😀".repeat(256) })[emoji128], "😀".repeat(256));
  assert.throws(() => normalizeBucketTagsMap({ [emoji129]: "v" }), /128/);
  assert.throws(() => normalizeBucketTagsMap({ k: "😀".repeat(257) }), /256/);

  // Prototype-safe keys: constructor, toString, __proto__ MUST NOT collide or pollute Object.prototype!
  const protoTags = Object.create(null);
  protoTags["constructor"] = "v1";
  protoTags["toString"] = "v2";
  protoTags["__proto__"] = "v3";
  protoTags[" spaced "] = "keep-spaces"; // NO .trim() mutation!
  const norm = normalizeBucketTagsMap(protoTags);
  assert.equal(Object.getPrototypeOf(norm), null);
  assert.equal(norm["constructor"], "v1");
  assert.equal(norm["toString"], "v2");
  assert.equal(norm["__proto__"], "v3");
  assert.equal(norm[" spaced "], "keep-spaces");
  assert.equal(bucketTagsEqual(norm, protoTags), true);
  assert.equal(bucketTagsEqual(null, {}), true);

  // Stale concurrent bucket tags edit blocked
  const bucketId = "c".repeat(64);
  let writes = 0;
  const stale = await executeVerifiedBucketTagsSave({
    expectedBucketId: bucketId,
    baselineTags: { env: "prod" },
    nextTags: { env: "prod", owner: "ops" },
    fetchLatestBucket: async () => ({ id: bucketId, tags: { env: "staging" } }),
    updateBucketTags: async () => {
      writes += 1;
      return { id: bucketId, tags: {} };
    },
  });
  assert.equal(stale.status, "stale");
  assert.equal(writes, 0);
});

test("P1-3: Object tagging preserves original keys (no .trim()), uses Unicode code points, and blocks stale overwrites", async () => {
  // Preserves exact keys including spaces, and counts Unicode code points (emoji = 1 char)
  const ok = normalizeObjectTagsInput([
    { Key: " retention ", Value: "30d" },
    { Key: "😀".repeat(128), Value: "😀".repeat(256) },
  ]);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.tags[0].Key, " retention ");
  }

  assert.equal(normalizeObjectTagsInput([{ Key: "😀".repeat(129), Value: "" }]).ok, false);
  assert.equal(normalizeObjectTagsInput([{ Key: "", Value: "v" }]).ok, false);
  assert.equal(
    normalizeObjectTagsInput(Array.from({ length: MAX_OBJECT_TAGS + 1 }, (_, i) => ({ Key: `k${i}`, Value: "v" }))).ok,
    false
  );

  // Order-independent equality
  assert.equal(
    objectTagsEqual(
      [
        { Key: "b", Value: "2" },
        { Key: "a", Value: "1" },
      ],
      [
        { Key: "a", Value: "1" },
        { Key: "b", Value: "2" },
      ]
    ),
    true
  );

  // Stale overwrite blocked when backup job adds retention=90d concurrently!
  let saveCalls = 0;
  const staleOutcome = await executeVerifiedObjectTagsSave({
    baselineTags: [{ Key: "env", Value: "prod" }],
    nextTags: [
      { Key: "env", Value: "prod" },
      { Key: "owner", Value: "ops" },
    ],
    fetchLatestTags: async () => ({
      unsupported: false,
      tags: [
        { Key: "env", Value: "prod" },
        { Key: "retention", Value: "90d" },
      ],
    }),
    saveTags: async (tags) => {
      saveCalls += 1;
      return { unsupported: false, tags };
    },
  });
  assert.equal(staleOutcome.status, "stale");
  assert.equal(saveCalls, 0);
  if (staleOutcome.status === "stale") {
    assert.equal(staleOutcome.latestTags.length, 2);
  }

  // Cancellation during verification never calls saveTags
  const ac = new AbortController();
  const cancelP = executeVerifiedObjectTagsSave({
    baselineTags: [],
    nextTags: [{ Key: "a", Value: "1" }],
    signal: ac.signal,
    fetchLatestTags: (signal) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const e = new Error("Aborted");
          e.name = "AbortError";
          reject(e);
        });
        setTimeout(() => resolve({ unsupported: false, tags: [] }), 500);
      }),
    saveTags: async (tags) => {
      saveCalls += 1;
      return { unsupported: false, tags };
    },
  });
  ac.abort();
  assert.equal((await cancelP).status, "cancelled");
  assert.equal(saveCalls, 0);

  // Happy path
  const okOutcome = await executeVerifiedObjectTagsSave({
    baselineTags: [{ Key: "env", Value: "prod" }],
    nextTags: [
      { Key: "env", Value: "prod" },
      { Key: "owner", Value: "ops" },
    ],
    fetchLatestTags: async () => ({
      unsupported: false,
      tags: [{ Key: "env", Value: "prod" }],
    }),
    saveTags: async (tags) => {
      saveCalls += 1;
      return { unsupported: false, tags };
    },
  });
  assert.equal(okOutcome.status, "ok");
  assert.equal(saveCalls, 1);
});
