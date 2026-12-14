import test from "node:test";
import assert from "node:assert/strict";
import {
  computePartitionUsage,
  doesPreviewNewLayoutMatchStaged,
  executeVerifiedLayoutApply,
  executeVerifiedLayoutPreview,
  executeVerifiedLayoutRevert,
  formatStagedLayoutSummary,
  hasStagedLayoutChanges,
  isPreviewLayoutError,
  isZeroPermissionAliasedBucket,
  serializeStagedLayoutSnapshot,
  summarizeLayoutComputation,
  summarizeStagedLayoutDiff,
} from "../src/lib/garage-v24.ts";
import {
  detectGarageAdminCapabilities,
  isGarageV23Line,
} from "../src/lib/garage-v23.ts";

test("hasStagedLayoutChanges & formatStagedLayoutSummary handle roles, parameters, and idle layouts", () => {
  assert.equal(hasStagedLayoutChanges(null), false);
  assert.equal(formatStagedLayoutSummary(null), "No staged changes");

  const idle = { version: 1, roles: [], stagedRoleChanges: [], stagedParameters: null };
  assert.equal(hasStagedLayoutChanges(idle), false);
  assert.equal(formatStagedLayoutSummary(idle), "No staged changes");

  const rolesOnly = {
    version: 1,
    roles: [],
    stagedRoleChanges: [{ id: "node1", zone: "dc1", capacity: 1024, tags: [] }],
    stagedParameters: null,
  };
  assert.equal(hasStagedLayoutChanges(rolesOnly), true);
  assert.equal(formatStagedLayoutSummary(rolesOnly), "1 role change(s) staged");

  const paramsOnly = {
    version: 1,
    roles: [],
    stagedRoleChanges: [],
    stagedParameters: { zoneRedundancy: { atLeast: 2 } },
  };
  assert.equal(hasStagedLayoutChanges(paramsOnly), true);
  assert.equal(formatStagedLayoutSummary(paramsOnly), "Layout parameters staged");

  const both = {
    version: 1,
    roles: [],
    stagedRoleChanges: [{ id: "node1", remove: true }],
    stagedParameters: { zoneRedundancy: "maximum" },
  };
  assert.equal(formatStagedLayoutSummary(both), "1 role change(s) & parameters staged");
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

test("computePartitionUsage clamps safely and returns null when available or total is missing/invalid", () => {
  assert.equal(computePartitionUsage(null), null);
  assert.equal(computePartitionUsage({ total: 0, available: 0 }), null);
  // Missing available MUST NOT default to 0 (which would falsely report 100% disk exhaustion)
  assert.equal(computePartitionUsage({ total: 1000, available: undefined }), null);
  assert.equal(computePartitionUsage({ total: 1000, available: Number.NaN }), null);
  assert.equal(computePartitionUsage({ total: 1000, available: -10 }), null);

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

test("summarizeStagedLayoutDiff explicitly lists removed, gateway-demoted, modified, and added nodes plus parameter changes", () => {
  const layout = {
    version: 8,
    parameters: { zoneRedundancy: { atLeast: 3 } },
    roles: [
      { id: "node-02", zone: "dc1", capacity: 2_000_000_000, tags: ["ssd"] },
      { id: "node-03", zone: "dc2", capacity: 2_000_000_000, tags: ["hdd"] },
      { id: "node-04", zone: "dc3", capacity: 2_000_000_000, tags: ["ssd"] },
    ],
    stagedRoleChanges: [
      { id: "node-01", zone: "dc4", capacity: 2_000_000_000, tags: ["nvme"] },
      { id: "node-02", zone: "dc1", capacity: 4_000_000_000, tags: ["ssd"] },
      { id: "node-03", remove: true },
      { id: "node-04", zone: "dc3", capacity: null, tags: ["gw"] },
    ],
    stagedParameters: { zoneRedundancy: { atLeast: 2 } },
  };

  const diff = summarizeStagedLayoutDiff(layout);
  assert.equal(diff.currentVersion, 8);
  assert.equal(diff.nextVersion, 9);
  assert.equal(diff.removedCount, 1);
  assert.equal(diff.demotedToGatewayCount, 1);
  assert.equal(diff.modifiedCount, 2);
  assert.equal(diff.addedCount, 1);
  assert.equal(diff.hasParameterChanges, true);
  assert.deepEqual(diff.parameterChanges, [
    {
      key: "zoneRedundancy",
      label: "Zone Redundancy",
      previousValue: "At least 3 zone(s)",
      nextValue: "At least 2 zone(s)",
    },
  ]);

  // Removed nodes must appear first, followed by Storage->Gateway demotions, then other modifications, then additions
  assert.deepEqual(
    diff.items.map((i) => ({ id: i.id, kind: i.kind, demotedToGateway: i.demotedToGateway })),
    [
      { id: "node-03", kind: "removed", demotedToGateway: false },
      { id: "node-04", kind: "modified", demotedToGateway: true },
      { id: "node-02", kind: "modified", demotedToGateway: false },
      { id: "node-01", kind: "added", demotedToGateway: false },
    ]
  );
  assert.equal(diff.items[0].previousZone, "dc2");
  assert.equal(diff.items[0].previousCapacity, 2_000_000_000);
  assert.equal(diff.items[1].previousCapacity, 2_000_000_000);
  assert.equal(diff.items[1].nextCapacity, null);
  assert.equal(diff.items[2].previousCapacity, 2_000_000_000);
  assert.equal(diff.items[2].nextCapacity, 4_000_000_000);
  assert.equal(diff.items[3].nextZone, "dc4");
});

test("executeVerifiedLayoutPreview rejects stale same-version staged mutations and supports v2.1-v2.3 fallback", async () => {
  const beforeLayout = {
    version: 5,
    roles: [
      { id: "node-1", zone: "dc1", capacity: 1000, tags: ["ssd"] },
      { id: "node-2", zone: "dc2", capacity: 1000, tags: ["ssd"] },
    ],
    stagedRoleChanges: [{ id: "node-1", zone: "dc1", capacity: 2000, tags: ["ssd"] }],
    stagedParameters: null,
  };
  const mutatedSameVersion = {
    ...beforeLayout,
    stagedRoleChanges: [
      ...beforeLayout.stagedRoleChanges,
      { id: "node-2", remove: true },
    ],
  };

  // 1. Concurrent admin stages a removal under the SAME version while Preview is in flight -> MUST reject!
  let fetchCount = 0;
  const staleDuringPreview = await executeVerifiedLayoutPreview({
    fetchLatestLayout: async () => (++fetchCount === 1 ? beforeLayout : mutatedSameVersion),
    previewClusterLayout: async () => ({
      message: ["preview"],
      newLayout: {
        version: 6,
        roles: [{ id: "node-1", zone: "dc1", capacity: 2000, tags: ["ssd"] }],
        stagedRoleChanges: [],
      },
      statistics: null,
    }),
  });
  assert.equal(staleDuringPreview.status, "stale");
  assert.match(staleDuringPreview.reason, /changed while generating preview/i);

  // 2. Preview response newLayout roles mismatch even if afterLayout reverted back -> MUST reject!
  assert.equal(
    doesPreviewNewLayoutMatchStaged(beforeLayout, {
      version: 6,
      roles: [{ id: "node-1", zone: "dc1", capacity: 2000, tags: ["ssd"] }], // missing node-2!
      stagedRoleChanges: [],
    }),
    false
  );
  const roleMismatch = await executeVerifiedLayoutPreview({
    fetchLatestLayout: async () => beforeLayout,
    previewClusterLayout: async () => ({
      message: ["preview"],
      newLayout: {
        version: 6,
        roles: [{ id: "node-1", zone: "dc1", capacity: 2000, tags: ["ssd"] }],
        stagedRoleChanges: [],
      },
      statistics: null,
    }),
  });
  assert.equal(roleMismatch.status, "stale");
  assert.match(roleMismatch.reason, /did not match/i);

  // 2b. Preview response layout parameters mismatch (e.g. concurrent zoneRedundancy change & revert) -> MUST reject!
  const beforeWithParams = {
    ...beforeLayout,
    parameters: { zoneRedundancy: { atLeast: 3 } },
    stagedParameters: { zoneRedundancy: { atLeast: 2 } },
  };
  assert.equal(
    doesPreviewNewLayoutMatchStaged(beforeWithParams, {
      version: 6,
      parameters: { zoneRedundancy: { atLeast: 3 } }, // mismatch vs staged atLeast: 2
      roles: [
        { id: "node-1", zone: "dc1", capacity: 2000, tags: ["ssd"] },
        { id: "node-2", zone: "dc2", capacity: 1000, tags: ["ssd"] },
      ],
      stagedRoleChanges: [],
    }),
    false
  );
  assert.equal(
    doesPreviewNewLayoutMatchStaged(beforeWithParams, {
      version: 6,
      parameters: { zoneRedundancy: { atLeast: 2 } },
      roles: [
        { id: "node-1", zone: "dc1", capacity: 2000, tags: ["ssd"] },
        { id: "node-2", zone: "dc2", capacity: 1000, tags: ["ssd"] },
      ],
      stagedRoleChanges: [],
    }),
    true
  );

  // 3. Legacy Garage v2.1–v2.3 response (no `statistics`, text `message[]` only) -> succeeds cleanly with stagedDiff!
  const legacyOk = await executeVerifiedLayoutPreview({
    fetchLatestLayout: async () => beforeLayout,
    previewClusterLayout: async () => ({
      message: ["Legacy text table from Garage v2.1/v2.3"],
      newLayout: {
        version: 6,
        roles: [
          { id: "node-1", zone: "dc1", capacity: 2000, tags: ["ssd"] },
          { id: "node-2", zone: "dc2", capacity: 1000, tags: ["ssd"] },
        ],
        stagedRoleChanges: [],
      },
    }),
  });
  assert.equal(legacyOk.status, "ok");
  assert.equal(legacyOk.baselineVersion, 5);
  assert.equal(legacyOk.stagedDiff.modifiedCount, 1);
  assert.equal(legacyOk.response.statistics, undefined);
});

test("executeVerifiedLayoutRevert verifies staged snapshot before reverting and blocks stale reverts", async () => {
  const layoutA = {
    version: 4,
    roles: [{ id: "node-1", zone: "dc1", capacity: 1000, tags: [] }],
    stagedRoleChanges: [{ id: "node-1", zone: "dc1", capacity: 2000, tags: [] }],
    stagedParameters: null,
  };
  const layoutB = {
    ...layoutA,
    stagedRoleChanges: [
      { id: "node-1", zone: "dc1", capacity: 3000, tags: [] },
    ],
  };
  const snapA = serializeStagedLayoutSnapshot(layoutA);
  let revertCalls = 0;

  // 1. Another admin modified staged changes -> MUST NOT blindly revert!
  const staleRes = await executeVerifiedLayoutRevert({
    expectedCurrentVersion: 4,
    expectedStagedSnapshot: snapA,
    fetchLatestLayout: async () => layoutB,
    revertClusterLayout: async () => {
      revertCalls += 1;
      return { ...layoutB, stagedRoleChanges: [] };
    },
  });
  assert.equal(staleRes.status, "stale");
  assert.equal(revertCalls, 0);

  // 2. Matching snapshot -> calls RevertClusterLayout once!
  const okRes = await executeVerifiedLayoutRevert({
    expectedCurrentVersion: 4,
    expectedStagedSnapshot: snapA,
    fetchLatestLayout: async () => layoutA,
    revertClusterLayout: async () => {
      revertCalls += 1;
      return { ...layoutA, stagedRoleChanges: [] };
    },
  });
  assert.equal(okRes.status, "ok");
  assert.equal(revertCalls, 1);
  assert.equal(hasStagedLayoutChanges(okRes.layout), false);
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
