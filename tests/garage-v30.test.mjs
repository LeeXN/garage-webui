import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_IMPLEMENTED_S3_OPERATIONS,
  ANONYMOUS_OWNER_OPERATIONS,
  ANONYMOUS_READ_OPERATIONS,
  ANONYMOUS_WRITE_OPERATIONS,
  MAX_BUCKET_TAGS,
  MAX_OBJECT_TAGS,
  anonymousAccessEqual,
  assessAnonymousAccessRisk,
  bucketTagsEqual,
  classifyAnonymousOperation,
  executeVerifiedAnonymousAccessSave,
  executeVerifiedBucketTagsSave,
  isBucketWebsiteEnabled,
  isGarageV3Line,
  normalizeAnonymousOperations,
  normalizeBucketTagsMap,
  normalizeBucketWebsite,
  normalizeObjectTagsInput,
} from "../src/lib/garage-v30.ts";

test("isGarageV3Line distinguishes v3.0.0-beta1 / v3.x from v2.x and invalid strings", () => {
  assert.equal(isGarageV3Line("v3.0.0-beta1"), true);
  assert.equal(isGarageV3Line("v3.0.0"), true);
  assert.equal(isGarageV3Line("3.1.2"), true);
  assert.equal(isGarageV3Line("v2.6.0"), false);
  assert.equal(isGarageV3Line("v2.1.0"), false);
  assert.equal(isGarageV3Line(null), false);
  assert.equal(isGarageV3Line(undefined), false);
  assert.equal(isGarageV3Line("invalid"), false);
});

test("isBucketWebsiteEnabled & normalizeBucketWebsite handle BOTH v2.x boolean+websiteConfig AND v3.0+ object format", () => {
  // v2.x disabled
  assert.equal(isBucketWebsiteEnabled({ websiteAccess: false }), false);
  assert.deepEqual(normalizeBucketWebsite({ websiteAccess: false, websiteConfig: null }), {
    enabled: false,
    indexDocument: null,
    errorDocument: null,
    routingRules: [],
    isV3Schema: false,
  });

  // v2.x enabled with websiteConfig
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

  // v3.0+ DISABLED object MUST NOT be treated as truthy! (critical regression guard)
  const v3DisabledWithPreservedConfig = {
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
  assert.equal(isBucketWebsiteEnabled(v3DisabledWithPreservedConfig), false);
  assert.deepEqual(normalizeBucketWebsite(v3DisabledWithPreservedConfig), {
    enabled: false,
    indexDocument: "index.html",
    errorDocument: "error.html",
    routingRules: v3DisabledWithPreservedConfig.websiteAccess.routingRules,
    isV3Schema: true,
  });

  // v3.0+ enabled object
  const v3Enabled = {
    websiteAccess: {
      enabled: true,
      indexDocument: "home.html",
      errorDocument: null,
      routingRules: [],
    },
  };
  assert.equal(isBucketWebsiteEnabled(v3Enabled), true);
  assert.deepEqual(normalizeBucketWebsite(v3Enabled), {
    enabled: true,
    indexDocument: "home.html",
    errorDocument: null,
    routingRules: [],
    isV3Schema: true,
  });
});

test("normalizeAnonymousOperations, classifyAnonymousOperation & assessAnonymousAccessRisk enforce upstream Garage v3.0 rules", () => {
  assert.ok(ANONYMOUS_READ_OPERATIONS.includes("GetObject"));
  assert.ok(ANONYMOUS_READ_OPERATIONS.includes("GetObjectTagging"));
  assert.ok(ANONYMOUS_WRITE_OPERATIONS.includes("PutObject"));
  assert.ok(ANONYMOUS_WRITE_OPERATIONS.includes("PutObjectTagging"));
  assert.ok(ANONYMOUS_OWNER_OPERATIONS.includes("PutBucketLifecycleConfiguration"));
  // Includes all read + write + owner ops plus "*"
  assert.equal(
    ALL_IMPLEMENTED_S3_OPERATIONS.size,
    ANONYMOUS_READ_OPERATIONS.length + ANONYMOUS_WRITE_OPERATIONS.length + ANONYMOUS_OWNER_OPERATIONS.length + 1
  );

  assert.equal(classifyAnonymousOperation("*"), "wildcard");
  assert.equal(classifyAnonymousOperation("GetObject"), "read");
  assert.equal(classifyAnonymousOperation("PutObject"), "write");
  assert.equal(classifyAnonymousOperation("PutBucketCors"), "owner");
  assert.equal(classifyAnonymousOperation("NotARealOp"), "unknown");

  // Sorting & deduplication (matches Garage CRDT)
  assert.deepEqual(normalizeAnonymousOperations(["ListObjectsV2", "GetObject", "GetObject"]), [
    "GetObject",
    "ListObjectsV2",
  ]);
  assert.deepEqual(normalizeAnonymousOperations(["GetObject", "*", "GetObject"]), ["*", "GetObject"]);
  // Reject unknown operations
  assert.throws(() => normalizeAnonymousOperations(["GetObject", "FakeOperation"]), /Unsupported S3 operation/);

  // Risk assessment levels
  assert.equal(assessAnonymousAccessRisk([]).level, "none");
  assert.equal(assessAnonymousAccessRisk(["GetObject", "HeadObject"]).level, "read");
  assert.equal(assessAnonymousAccessRisk(["GetObject", "HeadObject"]).requiresExplicitCheckbox, false);
  assert.equal(assessAnonymousAccessRisk(["GetObject", "PutObject"]).level, "write");
  assert.equal(assessAnonymousAccessRisk(["GetObject", "PutObject"]).requiresExplicitCheckbox, true);
  assert.equal(assessAnonymousAccessRisk(["DeleteBucketCors"]).level, "critical");
  assert.equal(assessAnonymousAccessRisk(["*"]).level, "critical");
  assert.equal(assessAnonymousAccessRisk(["*"]).requiresExplicitCheckbox, true);

  // Deep equality (handles null/undefined/[] and ordering)
  assert.equal(anonymousAccessEqual(null, { allowedOperations: [] }), true);
  assert.equal(
    anonymousAccessEqual({ allowedOperations: ["ListObjectsV2", "GetObject"] }, { allowedOperations: ["GetObject", "ListObjectsV2"] }),
    true
  );
  assert.equal(
    anonymousAccessEqual({ allowedOperations: ["GetObject"] }, { allowedOperations: ["GetObject", "HeadObject"] }),
    false
  );
});

test("executeVerifiedAnonymousAccessSave guards against stale concurrent edits, cancellation, bucket ID mismatch, and silent no-ops", async () => {
  const bucketId = "a".repeat(64);
  const makeBucket = (ops, id = bucketId) => ({
    id,
    anonymousAccess: ops ? { allowedOperations: ops } : null,
  });

  // 1. Happy path
  let updateCalls = 0;
  const ok = await executeVerifiedAnonymousAccessSave({
    expectedBucketId: bucketId,
    baselineOperations: [],
    nextOperations: ["HeadObject", "GetObject"],
    fetchLatestBucket: async () => makeBucket([]),
    updateBucketAnonymousAccess: async (id, anon) => {
      updateCalls += 1;
      assert.equal(id, bucketId);
      assert.deepEqual(anon, { allowedOperations: ["GetObject", "HeadObject"] });
      return makeBucket(anon.allowedOperations);
    },
  });
  assert.equal(ok.status, "ok");
  assert.equal(updateCalls, 1);

  // 2. Concurrent modification detected before write -> stale, NEVER calls update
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

  // 3. Bucket ID mismatch -> stale, NEVER calls update
  const mismatch = await executeVerifiedAnonymousAccessSave({
    expectedBucketId: bucketId,
    baselineOperations: [],
    nextOperations: ["GetObject"],
    fetchLatestBucket: async () => makeBucket([], "b".repeat(64)),
    updateBucketAnonymousAccess: async () => {
      updateCalls += 1;
      return makeBucket(["GetObject"]);
    },
  });
  assert.equal(mismatch.status, "stale");
  assert.equal(updateCalls, 0);

  // 4. Aborted during verification -> cancelled, NEVER calls update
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
  const cancelled = await cancelledPromise;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(updateCalls, 0);

  // 5. Server silently ignores anonymousAccess (e.g. older Garage v2.x) -> not_applied
  const notApplied = await executeVerifiedAnonymousAccessSave({
    expectedBucketId: bucketId,
    baselineOperations: [],
    nextOperations: ["GetObject"],
    fetchLatestBucket: async () => makeBucket(null),
    updateBucketAnonymousAccess: async () => makeBucket(null),
  });
  assert.equal(notApplied.status, "not_applied");
});

test("normalizeBucketTagsMap, bucketTagsEqual & executeVerifiedBucketTagsSave enforce limits and handle empty->null equivalence", async () => {
  assert.deepEqual(normalizeBucketTagsMap({ env: "prod", team: "backup" }), { env: "prod", team: "backup" });
  assert.deepEqual(normalizeBucketTagsMap({ emptyVal: "" }), { emptyVal: "" });
  assert.equal(bucketTagsEqual(null, {}), true);
  assert.equal(bucketTagsEqual(undefined, {}), true);
  assert.equal(bucketTagsEqual({ a: "1", b: "2" }, { b: "2", a: "1" }), true);
  assert.equal(bucketTagsEqual({ a: "1" }, { a: "2" }), false);

  // Key / value / count limits
  assert.throws(() => normalizeBucketTagsMap({ "": "val" }), /empty/);
  assert.throws(() => normalizeBucketTagsMap({ ["k".repeat(129)]: "val" }), /128/);
  assert.throws(() => normalizeBucketTagsMap({ ok: "v".repeat(257) }), /256/);
  const tooMany = {};
  for (let i = 0; i < MAX_BUCKET_TAGS + 1; i++) tooMany[`k${i}`] = "v";
  assert.throws(() => normalizeBucketTagsMap(tooMany), /at most 50/);

  // executeVerifiedBucketTagsSave: clearing tags -> Garage returns tags: null -> verified OK!
  const bucketId = "c".repeat(64);
  const cleared = await executeVerifiedBucketTagsSave({
    expectedBucketId: bucketId,
    baselineTags: { env: "prod" },
    nextTags: {},
    fetchLatestBucket: async () => ({ id: bucketId, tags: { env: "prod" } }),
    updateBucketTags: async (_id, tags) => {
      assert.deepEqual(tags, {});
      return { id: bucketId, tags: null };
    },
  });
  assert.equal(cleared.status, "ok");

  // Stale concurrent edit blocked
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

test("normalizeObjectTagsInput validates S3 object tagging constraints (max 10, key/value bounds, duplicates)", () => {
  const ok = normalizeObjectTagsInput([
    { Key: "retention", Value: "30d" },
    { Key: "empty", Value: "" },
  ]);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.tags, [
      { Key: "retention", Value: "30d" },
      { Key: "empty", Value: "" },
    ]);
  }

  assert.equal(normalizeObjectTagsInput([]).ok, true);
  assert.equal(normalizeObjectTagsInput("not-an-array").ok, false);
  assert.equal(normalizeObjectTagsInput([{ Key: "", Value: "v" }]).ok, false);
  assert.equal(normalizeObjectTagsInput([{ Key: "k".repeat(129), Value: "v" }]).ok, false);
  assert.equal(normalizeObjectTagsInput([{ Key: "k", Value: "v".repeat(257) }]).ok, false);
  assert.equal(
    normalizeObjectTagsInput([
      { Key: "dup", Value: "1" },
      { Key: "dup", Value: "2" },
    ]).ok,
    false
  );

  const eleven = Array.from({ length: MAX_OBJECT_TAGS + 1 }, (_, i) => ({
    Key: `k${i}`,
    Value: `v${i}`,
  }));
  assert.equal(normalizeObjectTagsInput(eleven).ok, false);
});
