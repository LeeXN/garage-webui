import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPaginatedListUrl,
  createS3PageEnrichController,
  enrichS3BucketStats,
  fetchBucketsPage,
  fetchKeysPage,
  formatConnectionParameters,
  isEndpointNotFoundError,
  isGaragePreV25,
  isGarageV25Line,
  mergeNodeResyncQueueLen,
  normalizeBucketInfoEntry,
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

test("P1-3: isEndpointNotFoundError strictly checks HTTP status and NEVER triggers N+1 fallback on 500/503/403 with 'not found' text", async () => {
  assert.equal(isEndpointNotFoundError(Object.assign(new Error("Not Found"), { status: 404 })), true);
  assert.equal(isEndpointNotFoundError(Object.assign(new Error("Method Not Allowed"), { status: 405 })), true);
  assert.equal(isEndpointNotFoundError(Object.assign(new Error("Not Implemented"), { status: 501 })), true);
  assert.equal(
    isEndpointNotFoundError(
      Object.assign(new Error("Bad request: Unknown API endpoint: GET /v2/ListBucketsInfo"), { status: 400 })
    ),
    true
  );

  // MUST NOT fall back on unrelated 400 or any 500/503/403 even if message contains "not found" or "404"!
  assert.equal(isEndpointNotFoundError(Object.assign(new Error("Bad request: invalid limit"), { status: 400 })), false);
  assert.equal(isEndpointNotFoundError(Object.assign(new Error("Backend not found"), { status: 500 })), false);
  assert.equal(isEndpointNotFoundError(Object.assign(new Error("Upstream returned 404"), { status: 503 })), false);
  assert.equal(isEndpointNotFoundError(Object.assign(new Error("Resource not found"), { status: 403 })), false);

  // Verify unknown-version fetchBucketsPage throws on 500 "Backend not found" without touching /v2/ListBuckets!
  const calls = [];
  await assert.rejects(
    () =>
      fetchBucketsPage({
        selfNodeVersion: null,
        pageSize: 10,
        fetchJson: async (url) => {
          calls.push(url);
          throw Object.assign(new Error("Backend not found"), { status: 500 });
        },
      }),
    /Backend not found/
  );
  assert.deepEqual(calls, ["/v2/ListBucketsInfo?limit=11"]);
});

test("P1-2 & P3-1: fetchBucketsPage distinguishes genuine zero stats from unavailable null stats and rejects non-array responses", async () => {
  // Genuine empty bucket -> objects: 0, bytes: 0
  const empty = normalizeBucketInfoEntry({ id: "empty", objects: 0, bytes: 0, quotas: { maxSize: null, maxObjects: null } });
  assert.equal(empty.objects, 0);
  assert.equal(empty.bytes, 0);

  // Unknown/missing stats -> null (NEVER 0!)
  const unknown = normalizeBucketInfoEntry({ id: "missing" });
  assert.equal(unknown.objects, null);
  assert.equal(unknown.bytes, null);
  assert.equal(unknown.quotas, null);

  // Legacy fallback: if GetBucketInfo fails for bucket 002, its stats MUST remain null while 001 has real stats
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
        ];
      }
      if (url.includes("id=002")) {
        throw Object.assign(new Error("Timeout"), { status: 504 });
      }
      return { id: "001", objects: 0, bytes: 0, quotas: { maxSize: null, maxObjects: null } };
    },
  });
  assert.equal(v24Res.source, "legacy-fallback");
  assert.equal(v24Res.items[0].objects, 0);
  assert.equal(v24Res.items[0].bytes, 0);
  assert.equal(v24Res.items[1].objects, null);
  assert.equal(v24Res.items[1].bytes, null);
  assert.equal(v24Res.items[1].quotas, null);
  assert.deepEqual(legacyCalls, [
    "/v2/ListBuckets",
    "/v2/GetBucketInfo?id=001",
    "/v2/GetBucketInfo?id=002",
  ]);

  // P3-1: Non-array payload from Admin API must throw format error instead of silently returning []
  await assert.rejects(
    () =>
      fetchBucketsPage({
        selfNodeVersion: "v2.6.0",
        pageSize: 10,
        fetchJson: async () => ({ error: "unexpected object" }),
      }),
    /Unexpected response format/
  );
  await assert.rejects(
    () =>
      fetchKeysPage({
        selfNodeVersion: "v2.6.0",
        pageSize: 10,
        fetchJson: async () => ({ not: "an array" }),
      }),
    /Unexpected response format/
  );
});

test("P1-1, P2-1, P2-2: enrichS3BucketStats covers 30/5000 late-ID sparse buckets, >100 legacy buckets, global+local alias dedup, cross-cluster guard, and unified deadline", async () => {
  // 1. 5,000-bucket cluster, user authorized on 30 buckets in the second half (IDs 3500..3529) + dual global/local alias on bucket 3500!
  const authorizedEntries = [];
  const requestedNames = [];
  for (let i = 3500; i < 3530; i++) {
    const id = `id-${String(i).padStart(5, "0")}`;
    const gAlias = `tenant-bucket-${i}`;
    const lAliases = i === 3500 ? ["local-alias-3500"] : [];
    authorizedEntries.push({
      id,
      globalAliases: [gAlias],
      localAliases: lAliases,
      permissions: { read: true, write: false, owner: false },
    });
    requestedNames.push(gAlias);
    if (i === 3500) requestedNames.push("local-alias-3500");
  }
  // Add a #1498 zero-permission local-aliased bucket (must be excluded!)
  authorizedEntries.push({
    id: "id-09999",
    globalAliases: [],
    localAliases: ["zero-perm"],
    permissions: { read: false, write: false, owner: false },
  });

  const fetchedUrls = [];
  const mockFetch = async (url) => {
    const s = String(url);
    fetchedUrls.push(s);
    if (s.includes("/v2/GetKeyInfo")) {
      return new Response(JSON.stringify({ accessKeyId: "GK1", buckets: authorizedEntries }), { status: 200 });
    }
    if (s.includes("/v2/GetBucketInfo?id=")) {
      const id = decodeURIComponent(s.split("id=")[1]);
      const num = Number(id.replace("id-", ""));
      return new Response(
        JSON.stringify({ id, objects: num - 3500, bytes: (num - 3500) * 100, quotas: { maxSize: null, maxObjects: null } }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected URL called: ${s}`);
  };

  const sparseRes = await enrichS3BucketStats({
    bucketNames: [...requestedNames, "zero-perm"],
    accessKeyId: "GK1",
    internalEndpoint: "http://garage:3900",
    primaryS3Endpoint: "http://garage:3900",
    adminBaseUrl: "http://garage:3903",
    adminToken: "admin-tok",
    budgetMs: 5000,
    fetchImpl: mockFetch,
  });
  assert.equal(sparseRes.complete, true);
  // ZERO calls to global /v2/ListBucketsInfo!
  assert.equal(fetchedUrls.some((u) => u.includes("ListBucketsInfo")), false);
  // 1 GetKeyInfo + 30 unique GetBucketInfo calls (bucket 3500 global+local deduplicated to 1 call; zero-perm excluded!)
  assert.equal(fetchedUrls.length, 31);
  assert.equal(sparseRes.statsByName["tenant-bucket-3500"].objects, 0);
  assert.equal(sparseRes.statsByName["local-alias-3500"].objects, 0);
  assert.equal(sparseRes.statsByName["tenant-bucket-3529"].objects, 29);
  assert.equal(sparseRes.statsByName["zero-perm"], undefined);

  // 2. >100 authorized buckets (120 buckets, no arbitrary .slice(0, 100) truncation!)
  const manyEntries = Array.from({ length: 120 }, (_, i) => ({
    id: `b-${i}`,
    globalAliases: [`many-${i}`],
    localAliases: [],
    permissions: { read: true, write: false, owner: false },
  }));
  const manyRes = await enrichS3BucketStats({
    bucketNames: manyEntries.map((e) => e.globalAliases[0]),
    accessKeyId: "GKmany",
    internalEndpoint: "http://garage:3900",
    primaryS3Endpoint: "http://garage:3900",
    adminBaseUrl: "http://garage:3903",
    adminToken: "admin-tok",
    budgetMs: 5000,
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes("GetKeyInfo")) {
        return new Response(JSON.stringify({ accessKeyId: "GKmany", buckets: manyEntries }), { status: 200 });
      }
      return new Response(JSON.stringify({ objects: 1, bytes: 10, quotas: { maxSize: null, maxObjects: null } }), { status: 200 });
    },
  });
  assert.equal(manyRes.complete, true);
  assert.equal(Object.keys(manyRes.statsByName).length, 120);
  assert.equal(manyRes.statsByName["many-119"].objects, 1);

  // 3. P2-2: Cross-cluster S3 endpoint skips Admin enrichment safely
  const crossRes = await enrichS3BucketStats({
    bucketNames: ["tenant-bucket-3500"],
    accessKeyId: "GK1",
    internalEndpoint: "https://other-cluster.example.com",
    primaryS3Endpoint: "http://garage:3900",
    adminBaseUrl: "http://garage:3903",
    adminToken: "admin-tok",
    fetchImpl: async () => {
      throw new Error("Must not call Admin API for a different S3 cluster!");
    },
  });
  assert.equal(crossRes.skippedCrossCluster, true);
  assert.deepEqual(crossRes.statsByName, {});

  // 4. P2-1: Aborted signal / expired budget stops promptly without returning fake 0s
  const ac = new AbortController();
  ac.abort();
  const abortedRes = await enrichS3BucketStats({
    bucketNames: ["tenant-bucket-3500"],
    accessKeyId: "GK1",
    internalEndpoint: "http://garage:3900",
    primaryS3Endpoint: "http://garage:3900",
    adminBaseUrl: "http://garage:3903",
    adminToken: "admin-tok",
    signal: ac.signal,
    fetchImpl: async () => {
      throw new Error("Must not fetch after abort!");
    },
  });
  assert.equal(abortedRes.complete, false);
  assert.deepEqual(abortedRes.statsByName, {});

  // 5. Slow Admin API exceeding budgetMs MID-FLIGHT: stops subsequent batches and preserves already-succeeded results!
  const midFlightBatches = [];
  const slowEntries = Array.from({ length: 15 }, (_, i) => ({
    id: `slow-${i}`,
    globalAliases: [`slow-b-${i}`],
    localAliases: [],
    permissions: { read: true, write: false, owner: false },
  }));
  const slowRes = await enrichS3BucketStats({
    bucketNames: slowEntries.map((e) => e.globalAliases[0]),
    accessKeyId: "GKslow",
    internalEndpoint: "http://garage:3900",
    primaryS3Endpoint: "http://garage:3900",
    adminBaseUrl: "http://garage:3903",
    adminToken: "admin-tok",
    budgetMs: 220,
    chunkSize: 5,
    fetchImpl: async (url, init) => {
      const s = String(url);
      if (s.includes("GetKeyInfo")) {
        return new Response(JSON.stringify({ accessKeyId: "GKslow", buckets: slowEntries }), { status: 200 });
      }
      const id = decodeURIComponent(s.split("id=")[1]);
      const idx = Number(id.replace("slow-", ""));
      midFlightBatches.push(idx);
      // Batch 0 (0..4) succeeds quickly (~20ms); Batch 1 (5..9) sleeps past budgetMs (220ms) and respects signal!
      const delayMs = idx < 5 ? 20 : 600;
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, delayMs);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
      return new Response(JSON.stringify({ objects: idx + 1, bytes: (idx + 1) * 10, quotas: { maxSize: null, maxObjects: null } }), { status: 200 });
    },
  });
  assert.equal(slowRes.complete, false);
  // Batch 0 (5 buckets) preserved, Batch 2 (10..14) NEVER started after budget expired!
  assert.equal(Object.keys(slowRes.statsByName).length, 5);
  assert.equal(slowRes.statsByName["slow-b-0"].objects, 1);
  assert.equal(slowRes.statsByName["slow-b-4"].objects, 5);
  assert.equal(slowRes.statsByName["slow-b-10"], undefined);
  assert.equal(midFlightBatches.some((idx) => idx >= 10), false);
});

test("Round-2 P1: createS3PageEnrichController handles page-switch abort recovery, 30/100 partial retry, and loading cleanup on complete pages", async () => {
  const ctrl = createS3PageEnrichController();
  const stateLog = [];

  // Build 100 buckets on page 1 (all missing stats) + 10 buckets on page 2 (all complete stats!)
  const page1Buckets = Array.from({ length: 100 }, (_, i) => ({
    id: `p1-b${i}`,
    objects: null,
  }));
  const page2CompleteBuckets = Array.from({ length: 10 }, (_, i) => ({
    id: `p2-b${i}`,
    objects: i + 1,
  }));

  // Scenario A + C: Start enriching Page 1, switch to Page 2 (complete stats) MID-FLIGHT -> aborts Page 1 & clears loading!
  let abortSeen = false;
  const p1InFlight = ctrl.runPageEnrichment({
    pageKey: "0:100",
    visibleBuckets: page1Buckets,
    fetchStats: (_names, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => {
          abortSeen = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
        setTimeout(() => resolve({}), 1000);
      }),
    onStateChange: (st) => stateLog.push({ ...st }),
    onStatsResolved: () => {},
  });

  // Switch to Page 2 where stats are already complete
  ctrl.cancelActive((st) => stateLog.push({ ...st }));
  const p2Res = await ctrl.runPageEnrichment({
    pageKey: "1:100",
    visibleBuckets: page2CompleteBuckets,
    fetchStats: async () => {
      throw new Error("Should not fetch for complete page 2");
    },
    onStateChange: (st) => stateLog.push({ ...st }),
    onStatsResolved: () => {},
  });
  const p1AbortedRes = await p1InFlight;

  assert.equal(abortSeen, true);
  assert.equal(p1AbortedRes.status, "aborted");
  assert.equal(p2Res.status, "noop");
  // Loading state MUST be false after switching to a complete page!
  assert.equal(stateLog[stateLog.length - 1].isEnriching, false);

  // Return to Page 1 -> ALL 100 buckets MUST be requested again (not stuck in attempted set!)
  // Scenario B: Budget returns only 30 out of 100 buckets -> remaining 70 are retryable, NOT permanently lost!
  let requestedOnReturn = [];
  const partialRes = await ctrl.runPageEnrichment({
    pageKey: "0:100",
    visibleBuckets: page1Buckets,
    fetchStats: async (names) => {
      requestedOnReturn = names;
      const out = {};
      for (const n of names.slice(0, 30)) {
        out[n] = { objects: 7, bytes: 70, quotas: { maxSize: null, maxObjects: null } };
      }
      return out;
    },
    onStateChange: (st) => stateLog.push({ ...st }),
    onStatsResolved: (resolved) => {
      for (const b of page1Buckets) {
        if (resolved[b.id]) b.objects = resolved[b.id].objects;
      }
    },
  });

  assert.equal(requestedOnReturn.length, 100, "Returning to aborted Page 1 must re-request all 100 buckets");
  assert.equal(partialRes.status, "completed");
  assert.equal(partialRes.resolvedCount, 30);
  assert.equal(partialRes.remainingCount, 70);
  assert.equal(stateLog[stateLog.length - 1].isEnriching, false);
  assert.equal(stateLog[stateLog.length - 1].retryableNames.length, 70);

  // Staying on Page 1 immediately re-running effect MUST NOT infinite-loop
  const stayNoop = await ctrl.runPageEnrichment({
    pageKey: "0:100",
    visibleBuckets: page1Buckets,
    fetchStats: async () => {
      throw new Error("Must not auto-loop on same page visit");
    },
    onStateChange: (st) => stateLog.push({ ...st }),
    onStatsResolved: () => {},
  });
  assert.equal(stayNoop.status, "noop");

  // Explicit retry (or leaving & returning to Page 1) MUST request ONLY the remaining 70 buckets!
  ctrl.clearDeferredForRetry();
  let requestedOnRetry = [];
  const retryRes = await ctrl.runPageEnrichment({
    pageKey: "0:100",
    visibleBuckets: page1Buckets,
    fetchStats: async (names) => {
      requestedOnRetry = names;
      const out = {};
      for (const n of names) {
        out[n] = { objects: 9, bytes: 90, quotas: { maxSize: null, maxObjects: null } };
      }
      return out;
    },
    onStateChange: (st) => stateLog.push({ ...st }),
    onStatsResolved: (resolved) => {
      for (const b of page1Buckets) {
        if (resolved[b.id]) b.objects = resolved[b.id].objects;
      }
    },
  });
  assert.equal(requestedOnRetry.length, 70, "Retry must request ONLY the 70 remaining buckets");
  assert.equal(retryRes.status, "completed");
  assert.equal(retryRes.resolvedCount, 70);
  assert.equal(retryRes.remainingCount, 0);
  assert.equal(page1Buckets.every((b) => typeof b.objects === "number"), true);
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
