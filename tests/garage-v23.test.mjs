import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWebUploadCorsRule,
  describeLifecycleFilter,
  normalizeCorsRuleInput,
  normalizeLifecycleRuleInput,
  normalizeWebsiteRoutingRuleInput,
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
