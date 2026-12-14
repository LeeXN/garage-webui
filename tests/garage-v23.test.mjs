import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWebUploadCorsRule,
  corsRulesEqual,
  describeLifecycleFilter,
  detectGarageAdminCapabilities,
  executeVerifiedLifecycleSave,
  isAllObjectsLifecycleFilter,
  isEnabledExpirationLifecycleRule,
  isGarageV21OrV22,
  isGarageV23Line,
  isGarageVersionAtLeast,
  lifecycleRulesEqual,
  mergeS3WebUploadCorsRules,
  normalizeCorsRuleInput,
  normalizeLifecycleRuleInput,
  normalizeWebsiteRoutingRuleInput,
  parseGarageVersion,
  validateLifecycleSnapshotBeforeConfirm,
  websiteRoutingRulesEqual,
} from "../src/lib/garage-v23.ts";

test("buildWebUploadCorsRule & normalizeCorsRuleInput produce valid Garage v2.3.0 cors.Rule payloads", () => {
  const quick = buildWebUploadCorsRule([" https://app.example.com "]);
  assert.equal(quick.ID, "webui-upload");
  assert.deepEqual(quick.AllowedOrigin, ["https://app.example.com"]);
  assert.deepEqual(quick.AllowedMethod, ["GET", "PUT", "POST", "DELETE", "HEAD"]);
  assert.deepEqual(quick.AllowedHeader, ["*"]);
  assert.deepEqual(quick.ExposeHeader, ["ETag"]);
  assert.equal(quick.MaxAgeSeconds, 3000);

  const custom = normalizeCorsRuleInput({
    id: "  custom-1  ",
    allowedOrigins: ["https://a.test", "https://a.test", " "],
    allowedMethods: ["get", "PUT", "INVALID"],
    allowedHeaders: ["Content-Type"],
    exposeHeaders: ["ETag"],
    maxAgeSeconds: 600,
  });
  assert.deepEqual(custom, {
    ID: "custom-1",
    AllowedOrigin: ["https://a.test"],
    AllowedMethod: ["GET", "PUT"],
    AllowedHeader: ["Content-Type"],
    ExposeHeader: ["ETag"],
    MaxAgeSeconds: 600,
  });

  assert.throws(() => normalizeCorsRuleInput({ allowedOrigins: [], allowedMethods: ["GET"] }), /Allowed Origin/);
  assert.throws(() => normalizeCorsRuleInput({ allowedOrigins: ["*"], allowedMethods: [] }), /Allowed Method/);
  assert.throws(
    () => normalizeCorsRuleInput({ allowedOrigins: ["*"], allowedMethods: ["GET"], maxAgeSeconds: -1 }),
    /MaxAgeSeconds/
  );
});

test("normalizeLifecycleRuleInput validates filters, multi-predicate And wrapping, and actions", () => {
  const single = normalizeLifecycleRuleInput({
    id: "expire-tmp",
    enabled: true,
    prefix: "tmp/",
    expirationDays: 30,
    abortIncompleteMpuDays: 7,
  });
  assert.deepEqual(single, {
    ID: "expire-tmp",
    Status: "Enabled",
    Filter: { Prefix: "tmp/" },
    Expiration: { Days: 30 },
    AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
  });
  assert.equal(describeLifecycleFilter(single.Filter), 'prefix="tmp/"');

  const multi = normalizeLifecycleRuleInput({
    enabled: false,
    prefix: "logs/",
    objectSizeGreaterThan: 1024,
    objectSizeLessThan: 1048576,
    expirationDate: "2027-01-01",
  });
  assert.deepEqual(multi, {
    Status: "Disabled",
    Filter: {
      And: {
        Prefix: "logs/",
        ObjectSizeGreaterThan: 1024,
        ObjectSizeLessThan: 1048576,
      },
    },
    Expiration: { Date: "2027-01-01T00:00:00Z" },
  });
  assert.equal(
    describeLifecycleFilter(multi.Filter),
    'prefix="logs/" & size > 1024 B & size < 1048576 B'
  );

  // Must require at least one action
  assert.throws(() => normalizeLifecycleRuleInput({ enabled: true, prefix: "tmp/" }), /at least Expiration/);
  // Cannot specify both Expiration Days and Date
  assert.throws(
    () => normalizeLifecycleRuleInput({ enabled: true, expirationDays: 10, expirationDate: "2027-01-01" }),
    /not both/
  );
  // Size bounds validation
  assert.throws(
    () =>
      normalizeLifecycleRuleInput({
        enabled: true,
        objectSizeGreaterThan: 500,
        objectSizeLessThan: 500,
        expirationDays: 7,
      }),
    /smaller than/
  );
});

test("normalizeWebsiteRoutingRuleInput validates condition, redirect, and mutual exclusivity", () => {
  const rule = normalizeWebsiteRoutingRuleInput({
    keyPrefixEquals: "old/",
    httpErrorCodeReturnedEquals: 404,
    protocol: "HTTPS",
    hostName: "example.com",
    replaceKeyPrefixWith: "new/",
    httpRedirectCode: 301,
  });
  assert.deepEqual(rule, {
    Condition: { KeyPrefixEquals: "old/", HttpErrorCodeReturnedEquals: 404 },
    Redirect: {
      Protocol: "https",
      HostName: "example.com",
      ReplaceKeyPrefixWith: "new/",
      HttpRedirectCode: 301,
    },
  });

  assert.throws(() => normalizeWebsiteRoutingRuleInput({}), /at least one target/);
  assert.throws(
    () =>
      normalizeWebsiteRoutingRuleInput({
        replaceKeyPrefixWith: "a/",
        replaceKeyWith: "b.html",
      }),
    /not both/
  );
  assert.throws(
    () => normalizeWebsiteRoutingRuleInput({ hostName: "example.com", httpRedirectCode: 200 }),
    /between 300 and 399/
  );
  assert.throws(
    () => normalizeWebsiteRoutingRuleInput({ hostName: "example.com", httpErrorCodeReturnedEquals: 200 }),
    /between 400 and 599/
  );
});

test("P1-1: Lifecycle expiration risk & whole-bucket scope detection", () => {
  const disabledExp = normalizeLifecycleRuleInput({
    enabled: false,
    expirationDays: 1,
  });
  assert.equal(isEnabledExpirationLifecycleRule(disabledExp), false);
  assert.equal(isAllObjectsLifecycleFilter(disabledExp.Filter), true);

  const enabledMpuOnly = normalizeLifecycleRuleInput({
    enabled: true,
    abortIncompleteMpuDays: 7,
  });
  assert.equal(isEnabledExpirationLifecycleRule(enabledMpuOnly), false);

  const enabledWholeBucketExp = normalizeLifecycleRuleInput({
    enabled: true,
    expirationDays: 1,
  });
  assert.equal(isEnabledExpirationLifecycleRule(enabledWholeBucketExp), true);
  assert.equal(isAllObjectsLifecycleFilter(enabledWholeBucketExp.Filter), true);

  const enabledScopedExp = normalizeLifecycleRuleInput({
    enabled: true,
    prefix: "tmp/",
    expirationDate: "2027-01-01",
  });
  assert.equal(isEnabledExpirationLifecycleRule(enabledScopedExp), true);
  assert.equal(isAllObjectsLifecycleFilter(enabledScopedExp.Filter), false);
});

test("P1-1b: validateLifecycleSnapshotBeforeConfirm blocks stale confirmation from re-enabling a rule disabled by another admin", () => {
  const bucketId = "a".repeat(64);
  const ruleAEnabled = normalizeLifecycleRuleInput({ id: "rule-a", enabled: true, prefix: "a/", expirationDays: 1 });
  const ruleADisabled = { ...ruleAEnabled, Status: "Disabled" };
  const ruleBDisabled = normalizeLifecycleRuleInput({ id: "rule-b", enabled: false, prefix: "b/", expirationDays: 30 });

  const baseline = [ruleAEnabled, ruleBDisabled];

  // Unchanged server state -> allowed
  const okRes = validateLifecycleSnapshotBeforeConfirm({
    expectedBucketId: bucketId,
    latestBucket: {
      id: bucketId,
      globalAliases: ["backups"],
      localAliases: [],
      websiteAccess: false,
      quotas: { maxSize: null, maxObjects: null },
      keys: [],
      lifecycleRules: baseline,
    },
    baselineRules: baseline,
  });
  assert.equal(okRes.ok, true);

  // Admin B disabled rule-a while Admin A had the confirm dialog open -> MUST reject!
  const staleRes = validateLifecycleSnapshotBeforeConfirm({
    expectedBucketId: bucketId,
    latestBucket: {
      id: bucketId,
      globalAliases: ["backups"],
      localAliases: [],
      websiteAccess: false,
      quotas: { maxSize: null, maxObjects: null },
      keys: [],
      lifecycleRules: [ruleADisabled, ruleBDisabled],
    },
    baselineRules: baseline,
  });
  assert.equal(staleRes.ok, false);
  assert.match(staleRes.reason, /modified by another session/i);

  // Bucket ID mismatch -> MUST reject!
  const mismatchRes = validateLifecycleSnapshotBeforeConfirm({
    expectedBucketId: bucketId,
    latestBucket: {
      id: "b".repeat(64),
      globalAliases: ["backups"],
      localAliases: [],
      websiteAccess: false,
      quotas: { maxSize: null, maxObjects: null },
      keys: [],
      lifecycleRules: baseline,
    },
    baselineRules: baseline,
  });
  assert.equal(mismatchRes.ok, false);
});

test("P1-1c: executeVerifiedLifecycleSave cancels cleanly during async verification without ever calling UpdateBucket, and guards all write paths", async () => {
  const bucketId = "a".repeat(64);
  const ruleA = normalizeLifecycleRuleInput({ id: "rule-a", enabled: true, prefix: "a/", expirationDays: 1 });
  const ruleBDisabled = normalizeLifecycleRuleInput({ id: "rule-b", enabled: false, prefix: "b/", expirationDays: 30 });
  const ruleBEnabled = { ...ruleBDisabled, Status: "Enabled" };

  const makeBucket = (lifecycleRules) => ({
    id: bucketId,
    globalAliases: ["backups"],
    localAliases: [],
    websiteAccess: false,
    quotas: { maxSize: null, maxObjects: null },
    keys: [],
    lifecycleRules,
  });

  // 1. User clicks Cancel / closes dialog WHILE GetBucketInfo is still in flight -> MUST NOT call UpdateBucket!
  let updateCalls = 0;
  const ac1 = new AbortController();
  const p1 = executeVerifiedLifecycleSave({
    bucketId,
    baselineRules: [ruleA, ruleBDisabled],
    nextRules: [ruleA, ruleBEnabled],
    signal: ac1.signal,
    fetchLatestBucket: (_id, signal) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
        setTimeout(() => resolve(makeBucket([ruleA, ruleBDisabled])), 500);
      }),
    updateBucketLifecycle: async () => {
      updateCalls += 1;
      return makeBucket([ruleA, ruleBEnabled]);
    },
  });
  ac1.abort();
  const res1 = await p1;
  assert.equal(res1.status, "cancelled");
  assert.equal(updateCalls, 0, "UpdateBucket MUST NOT be called when cancelled during verification");

  // 2. Abort fires right as fetchLatestBucket resolves (before UpdateBucket dispatch) -> MUST NOT call UpdateBucket!
  const ac2 = new AbortController();
  const res2 = await executeVerifiedLifecycleSave({
    bucketId,
    baselineRules: [ruleA, ruleBDisabled],
    nextRules: [ruleA, ruleBEnabled],
    signal: ac2.signal,
    fetchLatestBucket: async () => {
      ac2.abort();
      return makeBucket([ruleA, ruleBDisabled]);
    },
    updateBucketLifecycle: async () => {
      updateCalls += 1;
      return makeBucket([ruleA, ruleBEnabled]);
    },
  });
  assert.equal(res2.status, "cancelled");
  assert.equal(updateCalls, 0, "UpdateBucket MUST NOT be called if aborted after fetch resolves");

  // 3. Stale snapshot detected on a normal Delete/Disable path (unified saveRules) -> MUST NOT call UpdateBucket!
  const res3 = await executeVerifiedLifecycleSave({
    bucketId,
    baselineRules: [ruleA, ruleBDisabled],
    nextRules: [ruleA], // user tried deleting ruleB
    fetchLatestBucket: async () => makeBucket([{ ...ruleA, Status: "Disabled" }, ruleBDisabled]),
    updateBucketLifecycle: async () => {
      updateCalls += 1;
      return makeBucket([ruleA]);
    },
  });
  assert.equal(res3.status, "stale");
  assert.equal(updateCalls, 0, "Stale delete/disable MUST NOT overwrite concurrent admin change");

  // 4. Matching snapshot without cancellation -> calls UpdateBucket once with verified physical bucketId
  let writtenBucketId = null;
  const res4 = await executeVerifiedLifecycleSave({
    bucketId,
    baselineRules: [ruleA, ruleBDisabled],
    nextRules: [ruleA, ruleBEnabled],
    fetchLatestBucket: async () => makeBucket([ruleA, ruleBDisabled]),
    updateBucketLifecycle: async (id, rulesToSave) => {
      updateCalls += 1;
      writtenBucketId = id;
      return makeBucket(rulesToSave);
    },
  });
  assert.equal(res4.status, "ok");
  assert.equal(updateCalls, 1);
  assert.equal(writtenBucketId, bucketId);
});

test("P1-2: mergeS3WebUploadCorsRules replaces ONLY ID=webui-upload and NEVER deletes unnamed third-party rules", () => {
  const existing = [
    {
      ID: "app-rule",
      AllowedOrigins: ["https://app.example.com"],
      AllowedMethods: ["GET", "HEAD"],
      AllowedHeaders: ["Authorization"],
    },
    {
      // Unnamed third-party rule with identical methods/headers/expose/maxAge=3000 MUST be preserved!
      AllowedOrigins: ["https://backup.example.com"],
      AllowedMethods: ["GET", "PUT", "POST", "DELETE", "HEAD"],
      AllowedHeaders: ["*"],
      ExposeHeaders: ["ETag"],
      MaxAgeSeconds: 3000,
    },
    {
      ID: "webui-upload",
      AllowedOrigins: ["https://old-webui.example.com"],
      AllowedMethods: ["GET", "PUT", "POST", "DELETE", "HEAD"],
      AllowedHeaders: ["*"],
      ExposeHeaders: ["ETag"],
      MaxAgeSeconds: 3000,
    },
  ];

  const merged = mergeS3WebUploadCorsRules(existing, ["https://webui.example.com"]);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].ID, "app-rule");
  assert.equal(merged[1].ID, undefined);
  assert.deepEqual(merged[1].AllowedOrigins, ["https://backup.example.com"]);
  assert.equal(merged[2].ID, "webui-upload");
  assert.deepEqual(merged[2].AllowedOrigins, ["https://webui.example.com"]);

  // Updating again replaces webui-upload in place without duplicating or touching unnamed rules
  const merged2 = mergeS3WebUploadCorsRules(merged, ["*"]);
  assert.equal(merged2.length, 3);
  assert.deepEqual(merged2[1].AllowedOrigins, ["https://backup.example.com"]);
  assert.deepEqual(merged2[2].AllowedOrigins, ["*"]);
});

test("P1-4: Normalized deep-equality checks catch silent no-op disables, deletes, and clears", () => {
  const lcEnabled = normalizeLifecycleRuleInput({ id: "r1", enabled: true, prefix: "tmp/", expirationDays: 7 });
  const lcDisabled = { ...lcEnabled, Status: "Disabled" };

  // Same length (1 === 1) but Status unchanged -> MUST detect failure!
  assert.equal(lifecycleRulesEqual([lcEnabled], [lcDisabled]), false);
  // Server returned same disabled rule with .000Z ISO date equivalence -> true
  assert.equal(
    lifecycleRulesEqual(
      [{ ID: "r1", Status: "Disabled", Filter: { Prefix: "tmp/" }, Expiration: { Date: "2027-01-01T00:00:00.000Z" } }],
      [{ ID: "r1", Status: "Disabled", Filter: { Prefix: "tmp/" }, Expiration: { Date: "2027-01-01T00:00:00Z" } }]
    ),
    true
  );
  // Clearing rules to [] when server still returns 1 rule -> MUST detect failure!
  assert.equal(lifecycleRulesEqual([lcEnabled], []), false);
  // Clearing rules to [] when server returns null -> true
  assert.equal(lifecycleRulesEqual(null, []), true);

  // CORS deep equality
  const c1 = buildWebUploadCorsRule(["https://webui.test"]);
  const c2 = buildWebUploadCorsRule(["*"]);
  assert.equal(corsRulesEqual([c1], [c2]), false);
  assert.equal(corsRulesEqual([c1], []), false);
  assert.equal(corsRulesEqual(null, []), true);
  assert.equal(corsRulesEqual([c1], [c1]), true);

  // Website routing rules deep equality
  const rr1 = normalizeWebsiteRoutingRuleInput({ keyPrefixEquals: "a/", replaceKeyPrefixWith: "b/", httpRedirectCode: 301 });
  const rr2 = normalizeWebsiteRoutingRuleInput({ keyPrefixEquals: "a/", replaceKeyPrefixWith: "c/", httpRedirectCode: 302 });
  assert.equal(websiteRoutingRulesEqual([rr1], [rr2]), false);
  assert.equal(websiteRoutingRulesEqual([rr1], []), false);
  assert.equal(websiteRoutingRulesEqual(undefined, []), true);
  assert.equal(websiteRoutingRulesEqual([rr1], [rr1]), true);
});

test("P2: Self-node version capability detection (v2.1, v2.2, v2.3-v2.6, v3.0-beta1, unknown)", () => {
  assert.deepEqual(parseGarageVersion("v2.3.0"), { major: 2, minor: 3, patch: 0 });
  assert.deepEqual(parseGarageVersion("v3.0.0-beta1"), { major: 3, minor: 0, patch: 0 });
  assert.equal(parseGarageVersion("unknown"), null);

  assert.equal(isGarageVersionAtLeast("v2.1.0", 2, 3), false);
  assert.equal(isGarageVersionAtLeast("v2.3.0", 2, 3), true);

  assert.equal(isGarageV21OrV22("v2.1.0"), true);
  assert.equal(isGarageV21OrV22("v2.2.0"), true);
  assert.equal(isGarageV21OrV22("v2.3.0"), false);
  assert.equal(isGarageV21OrV22(null), false);

  assert.equal(isGarageV23Line("v2.2.0"), false);
  assert.equal(isGarageV23Line("v2.3.0"), true);
  assert.equal(isGarageV23Line("v2.6.0"), true);
  // Garage v3.0+ is now supported and retains v2.3+ Admin API capabilities
  assert.equal(isGarageV23Line("v3.0.0-beta1"), true);

  const emptyBucket = {
    id: "a".repeat(64),
    globalAliases: ["b"],
    localAliases: [],
    websiteAccess: false,
    quotas: { maxSize: null, maxObjects: null },
    keys: [],
  };

  const v21Caps = detectGarageAdminCapabilities({ selfNodeVersion: "v2.1.0", bucket: emptyBucket });
  assert.equal(v21Caps.supportsAdminCors, false);
  assert.equal(v21Caps.supportsAdminLifecycle, false);
  assert.equal(v21Caps.supportsWebsiteRoutingRules, false);
  assert.equal(v21Caps.supportsStructuredStats, false);

  // Even on an empty bucket where Garage may omit null corsRules/lifecycleRules, node=self v2.3.0 enables v2.3 UI!
  const v23Caps = detectGarageAdminCapabilities({ selfNodeVersion: "v2.3.0", bucket: emptyBucket });
  assert.equal(v23Caps.supportsAdminCors, true);
  assert.equal(v23Caps.supportsAdminLifecycle, true);
  assert.equal(v23Caps.supportsWebsiteRoutingRules, true);
  assert.equal(v23Caps.supportsStructuredStats, true);

  // Garage v3.0-beta1 enables both v2.3+ and v3.0+ capabilities
  const v3Caps = detectGarageAdminCapabilities({ selfNodeVersion: "v3.0.0-beta1", bucket: emptyBucket });
  assert.equal(v3Caps.supportsAdminCors, true);
  assert.equal(v3Caps.supportsStructuredStats, true);
  assert.equal(v3Caps.supportsAnonymousAccess, true);
  assert.equal(v3Caps.supportsBucketTags, true);
  assert.equal(v3Caps.websitePreservesConfigOnDisable, true);

  // Unknown self node version falls back to bucket fields if present, conservative false otherwise
  const unknownEmpty = detectGarageAdminCapabilities({ selfNodeVersion: null, bucket: emptyBucket });
  assert.equal(unknownEmpty.supportsAdminCors, false);
  assert.equal(unknownEmpty.supportsStructuredStats, false);
});
