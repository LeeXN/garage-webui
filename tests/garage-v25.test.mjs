import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPaginatedListUrl,
  fetchBucketsPage,
  fetchKeysPage,
  formatConnectionParameters,
  isEndpointNotFoundError,
  isGaragePreV25,
  isGarageV25Line,
  mergeNodeResyncQueueLen,
  normalizeKeyInfoEntry,
  sliceInclusiveKeysetPage,
  sliceLegacyKeysetPage,
} from "../src/lib/garage-v25.ts";

test("isGarageV25Line & isGaragePreV25 accurately classify v2.1-v2.4, v2.5-v2.6, and v3.0-beta1", () => {
  assert.equal(isGarageV25Line("v2.5.0"), true);
  assert.equal(isGarageV25Line("v2.6.0"), true);
  assert.equal(isGarageV25Line("v2.4.1"), false);
  assert.equal(isGarageV25Line("v3.0.0-beta1"), false);
  assert.equal(isGarageV25Line(null), false);

  assert.equal(isGaragePreV25("v2.1.0"), true);
  assert.equal(isGaragePreV25("v2.4.1"), true);
  assert.equal(isGaragePreV25("v2.5.0"), false);
  assert.equal(isGaragePreV25("v3.0.0-beta1"), false);
});

test("buildPaginatedListUrl & sliceInclusiveKeysetPage paginate cleanly with zero duplicates or skips", () => {
  assert.equal(buildPaginatedListUrl("/v2/ListBucketsInfo", { limit: 51 }), "/v2/ListBucketsInfo?limit=51");
  assert.equal(
    buildPaginatedListUrl("/v2/ListKeysInfo", { offset: "GK123", limit: 26 }),
    "/v2/ListKeysInfo?offset=GK123&limit=26"
  );

  const all = ["b1", "b2", "b3", "b4", "b5"].map((id) => ({ id }));

  // Simulate Garage v2.5+ inclusive offset with limit = pageSize + 1 (pageSize = 2)
  const serverFetch = (offset, limit) => {
    const start = offset ? all.findIndex((x) => x.id >= offset) : 0;
    return start === -1 ? [] : all.slice(start, start + limit);
  };

  const p1 = sliceInclusiveKeysetPage(serverFetch(null, 3), 2, (x) => x.id);
  assert.deepEqual(p1.items.map((x) => x.id), ["b1", "b2"]);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.nextOffset, "b3");

  const p2 = sliceInclusiveKeysetPage(serverFetch(p1.nextOffset, 3), 2, (x) => x.id);
  assert.deepEqual(p2.items.map((x) => x.id), ["b3", "b4"]);
  assert.equal(p2.hasMore, true);
  assert.equal(p2.nextOffset, "b5");

  const p3 = sliceInclusiveKeysetPage(serverFetch(p2.nextOffset, 3), 2, (x) => x.id);
  assert.deepEqual(p3.items.map((x) => x.id), ["b5"]);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.nextOffset, null);

  // Legacy client-side keyset slicing matches strict code-point ordering (including mixed-case IDs)
  const mixed = ["b1", "B2", "a1", "A2"].map((id) => ({ id }));
  const mp1 = sliceLegacyKeysetPage(mixed, null, 2, (x) => x.id);
  const mp2 = sliceLegacyKeysetPage(mixed, mp1.nextOffset, 2, (x) => x.id);
  assert.deepEqual(
    [...mp1.items, ...mp2.items].map((x) => x.id),
    ["A2", "B2", "a1", "b1"]
  );
  assert.equal(mp2.hasMore, false);
});

test("normalizeKeyInfoEntry handles ListKeysInfo & legacy ListKeys, respects #1498 zero-perm buckets, and strips secrets", () => {
  const fromBulk = normalizeKeyInfoEntry({
    accessKeyId: "GKabc123",
    secretAccessKey: "SHOULD-NOT-PASS-THROUGH",
    name: "backup-key",
    created: "2026-12-01T00:00:00Z",
    expiration: "2027-01-01T00:00:00Z",
    expired: false,
    permissions: { createBucket: true },
    buckets: [
      { id: "b1", permissions: { read: true, write: false, owner: false } },
      // Garage #1498 zero-permission local-aliased bucket should NOT count as an authorized bucket
      { id: "b2", localAliases: ["zero"], permissions: { read: false, write: false, owner: false } },
    ],
  });
  assert.equal(fromBulk.id, "GKabc123");
  assert.equal(fromBulk.accessKeyId, "GKabc123");
  assert.equal(fromBulk.permissions?.createBucket, true);
  assert.equal(fromBulk.bucketsCount, 1);
  assert.equal(fromBulk.totalLinkedBucketsCount, 2);
  assert.equal("secretAccessKey" in fromBulk, false);

  const fromLegacy = normalizeKeyInfoEntry({ id: "GKlegacy", name: "old-key" });
  assert.equal(fromLegacy.id, "GKlegacy");
  assert.equal(fromLegacy.permissions, undefined);
  assert.equal(fromLegacy.bucketsCount, undefined);
});

test("fetchBucketsPage uses single ListBucketsInfo on v2.5+, never falls back to N+1 on 5xx, and paginates legacy cleanly", async () => {
  const calls = [];
  const v26Res = await fetchBucketsPage({
    selfNodeVersion: "v2.6.0",
    offset: null,
    pageSize: 2,
    fetchJson: async (url) => {
      calls.push(url);
      return [
        { id: "001", globalAliases: ["a"], objects: 10, bytes: 1024, quotas: { maxSize: null, maxObjects: null } },
        { id: "002", globalAliases: ["b"], objects: 20, bytes: 2048, quotas: { maxSize: null, maxObjects: null } },
        { id: "003", globalAliases: ["c"], objects: 30, bytes: 4096, quotas: { maxSize: null, maxObjects: null } },
      ];
    },
  });
  assert.deepEqual(calls, ["/v2/ListBucketsInfo?limit=3"]);
  assert.equal(v26Res.source, "v2.5-bulk");
  assert.equal(v26Res.items.length, 2);
  assert.equal(v26Res.hasMore, true);
  assert.equal(v26Res.nextOffset, "003");

  // 503 on confirmed v2.6.0 MUST throw instead of triggering an N+1 fallback storm
  const errorCalls = [];
  await assert.rejects(
    () =>
      fetchBucketsPage({
        selfNodeVersion: "v2.6.0",
        pageSize: 2,
        fetchJson: async (url) => {
          errorCalls.push(url);
          const err = new Error("Service Unavailable");
          err.status = 503;
          throw err;
        },
      }),
    /Service Unavailable/
  );
  assert.deepEqual(errorCalls, ["/v2/ListBucketsInfo?limit=3"]);

  // Confirmed v2.4.1: uses ListBuckets, slices ONLY page 1 (2 items out of 4), enriches ONLY those 2!
  const legacyCalls = [];
  const v24Res = await fetchBucketsPage({
    selfNodeVersion: "v2.4.1",
    pageSize: 2,
    fetchJson: async (url) => {
      legacyCalls.push(url);
      if (url === "/v2/ListBuckets") {
        return [
          { id: "001", globalAliases: ["a"], localAliases: [] },
          { id: "002", globalAliases: ["b"], localAliases: [] },
          { id: "003", globalAliases: ["c"], localAliases: [] },
          { id: "004", globalAliases: ["d"], localAliases: [] },
        ];
      }
      return { id: url.split("id=")[1], objects: 5, bytes: 500, quotas: { maxSize: null, maxObjects: null } };
    },
  });
  assert.equal(v24Res.source, "legacy-fallback");
  assert.equal(v24Res.totalCount, 4);
  assert.equal(v24Res.items.length, 2);
  assert.equal(v24Res.nextOffset, "003");
  // Must ONLY fetch GetBucketInfo for 001 & 002, NOT 003 & 004!
  assert.deepEqual(legacyCalls, [
    "/v2/ListBuckets",
    "/v2/GetBucketInfo?id=001",
    "/v2/GetBucketInfo?id=002",
  ]);

  // Unknown version: falls back ONLY on 404/405/501 or Garage's real HTTP 400 "Unknown API endpoint", NOT on 500 or unrelated 400
  const err404 = Object.assign(new Error("Not Found"), { status: 404 });
  const errGarage400Unknown = Object.assign(
    new Error("Bad request: Unknown API endpoint: GET /v2/ListBucketsInfo"),
    { status: 400 }
  );
  const errOther400 = Object.assign(new Error("Bad request: invalid limit"), { status: 400 });
  const err500 = Object.assign(new Error("Internal Error"), { status: 500 });
  assert.equal(isEndpointNotFoundError(err404), true);
  assert.equal(isEndpointNotFoundError(errGarage400Unknown), true);
  assert.equal(isEndpointNotFoundError(errOther400), false);
  assert.equal(isEndpointNotFoundError(err500), false);
});

test("fetchKeysPage uses ListKeysInfo on v2.5+ and falls back to ListKeys on v2.1-v2.4", async () => {
  const calls = [];
  const resV25 = await fetchKeysPage({
    selfNodeVersion: "v2.5.0",
    offset: "GK10",
    pageSize: 2,
    fetchJson: async (url) => {
      calls.push(url);
      return [
        { accessKeyId: "GK10", name: "k1", expired: false, permissions: { createBucket: true }, buckets: [] },
        { accessKeyId: "GK20", name: "k2", expired: true, permissions: { createBucket: false }, buckets: [] },
      ];
    },
  });
  assert.deepEqual(calls, ["/v2/ListKeysInfo?offset=GK10&limit=3"]);
  assert.equal(resV25.source, "v2.5-bulk");
  assert.equal(resV25.hasMore, false);
  assert.equal(resV25.items[0].id, "GK10");
  assert.equal(resV25.items[1].expired, true);

  const legacyCalls = [];
  const resV23 = await fetchKeysPage({
    selfNodeVersion: "v2.3.0",
    pageSize: 1,
    fetchJson: async (url) => {
      legacyCalls.push(url);
      return [
        { id: "GK2", name: "two" },
        { id: "GK1", name: "one" },
      ];
    },
  });
  assert.deepEqual(legacyCalls, ["/v2/ListKeys"]);
  assert.equal(resV23.source, "legacy-fallback");
  assert.equal(resV23.items[0].id, "GK1");
  assert.equal(resV23.hasMore, true);
  assert.equal(resV23.nextOffset, "GK2");
});

test("mergeNodeResyncQueueLen & formatConnectionParameters handle v2.5+ fields and legacy fallbacks", () => {
  assert.equal(mergeNodeResyncQueueLen(12, 99), 12);
  assert.equal(mergeNodeResyncQueueLen(0, 5), 0);
  assert.equal(mergeNodeResyncQueueLen(null, 7), 7);
  assert.equal(mergeNodeResyncQueueLen(null, null), null);

  assert.equal(formatConnectionParameters(null), null);
  assert.deepEqual(
    formatConnectionParameters({
      region: "eu-west-1",
      s3Endpoint: "https://s3.example.com",
      s3UsePathStyle: true,
      k2vEndpoint: "https://k2v.example.com",
    }),
    {
      region: "eu-west-1",
      s3Endpoint: "https://s3.example.com",
      s3AddressingStyle: "Path-style",
      k2vEndpoint: "https://k2v.example.com",
    }
  );
  assert.deepEqual(formatConnectionParameters({ region: "garage" }), {
    region: "garage",
    s3Endpoint: null,
    s3AddressingStyle: null,
    k2vEndpoint: null,
  });
});
