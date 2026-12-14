import test from "node:test";
import assert from "node:assert/strict";
import {
  computePartitionUsage,
  executeVerifiedLayoutApply,
  hasStagedLayoutChanges,
  isPreviewLayoutError,
  isZeroPermissionAliasedBucket,
  serializeStagedLayoutSnapshot,
  summarizeLayoutComputation,
} from "../src/lib/garage-v24.ts";
import {
  detectGarageAdminCapabilities,
  isGarageV23Line,
} from "../src/lib/garage-v23.ts";

test("hasStagedLayoutChanges accurately distinguishes empty stagedRoleChanges [] from real staged changes", () => {
  assert.equal(hasStagedLayoutChanges(null), false);
  assert.equal(
    hasStagedLayoutChanges({ version: 1, roles: [], stagedRoleChanges: [], stagedParameters: null }),
    false
  );
  assert.equal(
    hasStagedLayoutChanges({
      version: 1,
      roles: [],
      stagedRoleChanges: [{ id: "node1", zone: "dc1", capacity: 1024, tags: [] }],
      stagedParameters: null,
    }),
    true
  );
  assert.equal(
    hasStagedLayoutChanges({
      version: 1,
      roles: [],
      stagedRoleChanges: [],
      stagedParameters: { zoneRedundancy: { atLeast: 2 } },
    }),
    true
  );
});

test("summarizeLayoutComputation & isPreviewLayoutError handle structured stats, warnings, and errors", () => {
  assert.equal(isPreviewLayoutError({ error: "Not enough zones" }), true);
  assert.equal(
    isPreviewLayoutError({
      message: ["ok"],
      newLayout: { version: 2, roles: [], stagedRoleChanges: [] },
      statistics: null,
    }),
    false
  );

  const summary = summarizeLayoutComputation({
    replicationFactor: 3,
    effectiveZoneRedundancy: 2,
    partitionSize: 8_388_608,
    previousPartitionSize: 4_194_304,
    lowPartitionSize: true,
    usableCapacity: 1_500_000_000,
    totalCapacity: 2_000_000_000,
    effectiveCapacity: 500_000_000,
    lowUsableCapacity: true,
    totalMovedPartitions: 42,
    zones: [
      {
        name: "dc1",
        totalReplicatedPartitions: 128,
        uniquePartitions: 128,
        totalCapacity: 1_000_000_000,
        usableCapacity: 750_000_000,
        nodes: [
          {
            id: "n1",
            tags: ["ssd"],
            storedPartitions: 128,
            newPartitions: 20,
            totalCapacity: 1_000_000_000,
            usableCapacity: 750_000_000,
          },
        ],
      },
      {
        name: "dc2",
        totalReplicatedPartitions: 128,
        uniquePartitions: 128,
        totalCapacity: 1_000_000_000,
        usableCapacity: 750_000_000,
        nodes: [
          {
            id: "n2",
            tags: ["hdd"],
            storedPartitions: 128,
            newPartitions: 22,
            totalCapacity: 1_000_000_000,
            usableCapacity: 750_000_000,
          },
        ],
      },
    ],
  });

  assert.equal(summary.usableRatioPercent, 75);
  assert.equal(summary.partitionSizeChanged, true);
  assert.equal(summary.hasWarnings, true);
  assert.equal(summary.warnings.length, 2);
  assert.equal(summary.zoneCount, 2);
  assert.equal(summary.nodeCount, 2);
  assert.equal(summary.totalMovedPartitions, 42);
});

test("computePartitionUsage clamps safely and handles missing/zero-total partitions", () => {
  assert.equal(computePartitionUsage(null), null);
  assert.equal(computePartitionUsage({ total: 0, available: 0 }), null);

  const normal = computePartitionUsage({ total: 1000, available: 250 });
  assert.deepEqual(normal, { total: 1000, available: 250, used: 750, usedPercent: 75 });

  // Guard against available > total
  const clamped = computePartitionUsage({ total: 1000, available: 1500 });
  assert.deepEqual(clamped, { total: 1000, available: 1000, used: 0, usedPercent: 0 });
});

test("isZeroPermissionAliasedBucket detects Garage v2.4.0 #1498 zero-permission aliased buckets cleanly", () => {
  assert.equal(
    isZeroPermissionAliasedBucket({
      localAliases: ["local-only"],
      permissions: { read: false, write: false, owner: false },
    }),
    true
  );
  assert.equal(
    isZeroPermissionAliasedBucket({
      bucketLocalAliases: ["local-only"],
      permissions: { read: false, write: false, owner: false },
    }),
    true
  );
  assert.equal(
    isZeroPermissionAliasedBucket({
      localAliases: ["local-read"],
      permissions: { read: true, write: false, owner: false },
    }),
    false
  );
  assert.equal(
    isZeroPermissionAliasedBucket({
      localAliases: [],
      permissions: { read: false, write: false, owner: false },
    }),
    false
  );
  assert.equal(isZeroPermissionAliasedBucket(null), false);
});

test("Garage v2.4.0 / v2.4.1 retains all v2.3+ Admin API capabilities", () => {
  assert.equal(isGarageV23Line("v2.4.0"), true);
  assert.equal(isGarageV23Line("v2.4.1"), true);
  const caps = detectGarageAdminCapabilities({ selfNodeVersion: "v2.4.1" });
  assert.equal(caps.supportsAdminCors, true);
  assert.equal(caps.supportsAdminLifecycle, true);
  assert.equal(caps.supportsWebsiteRoutingRules, true);
  assert.equal(caps.supportsStructuredStats, true);
});

test("executeVerifiedLayoutApply blocks stale staged changes, honors AbortSignal cancellation, and applies matching layouts", async () => {
  const stagedA = {
    version: 2,
    roles: [{ id: "node-1", zone: "dc1", capacity: 1000, tags: ["ssd"] }],
    stagedRoleChanges: [{ id: "node-1", zone: "dc1", capacity: 2000, tags: ["ssd"] }],
    stagedParameters: null,
  };
  const stagedWithRemoval = {
    ...stagedA,
    stagedRoleChanges: [
      ...stagedA.stagedRoleChanges,
      { id: "node-2", remove: true },
    ],
  };
  const snapshotA = serializeStagedLayoutSnapshot(stagedA);

  let applyCalls = 0;

  // 1. Concurrent admin adds a node removal while Preview dialog is open (same version 2!) -> MUST reject as stale!
  const staleRes = await executeVerifiedLayoutApply({
    expectedCurrentVersion: 2,
    expectedStagedSnapshot: snapshotA,
    fetchLatestLayout: async () => stagedWithRemoval,
    applyClusterLayout: async () => {
      applyCalls += 1;
      return { message: [], layout: { ...stagedWithRemoval, version: 3, stagedRoleChanges: [] } };
    },
  });
  assert.equal(staleRes.status, "stale");
  assert.match(staleRes.reason, /modified by another session/i);
  assert.equal(applyCalls, 0);

  // 2. Abort during pre-apply GetClusterLayout verification -> MUST cancel without calling ApplyClusterLayout!
  const ac = new AbortController();
  const cancelPromise = executeVerifiedLayoutApply({
    expectedCurrentVersion: 2,
    expectedStagedSnapshot: snapshotA,
    signal: ac.signal,
    fetchLatestLayout: (signal) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
        setTimeout(() => resolve(stagedA), 500);
      }),
    applyClusterLayout: async () => {
      applyCalls += 1;
      return { message: [], layout: { ...stagedA, version: 3, stagedRoleChanges: [] } };
    },
  });
  ac.abort();
  const cancelRes = await cancelPromise;
  assert.equal(cancelRes.status, "cancelled");
  assert.equal(applyCalls, 0);

  // 3. Matching version & staged snapshot -> calls ApplyClusterLayout(3) once!
  let appliedVersion = null;
  const okRes = await executeVerifiedLayoutApply({
    expectedCurrentVersion: 2,
    expectedStagedSnapshot: snapshotA,
    fetchLatestLayout: async () => stagedA,
    applyClusterLayout: async (ver) => {
      applyCalls += 1;
      appliedVersion = ver;
      return { message: ["ok"], layout: { ...stagedA, version: ver, stagedRoleChanges: [] }, statistics: null };
    },
  });
  assert.equal(okRes.status, "ok");
  assert.equal(applyCalls, 1);
  assert.equal(appliedVersion, 3);
});
