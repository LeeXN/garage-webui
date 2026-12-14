import type {
  ApplyClusterLayoutResponse,
  ClusterLayout,
  ComputationStat,
  DiskPartitionSpace,
  PreviewClusterLayoutResponse,
} from "@/hooks/use-garage";

/**
 * Checks whether a Garage cluster layout actually has staged role or parameter changes.
 * Unlike truthiness checks on `stagedRoleChanges` (which is `[]` when empty), this accurately
 * distinguishes staged changes from an idle layout.
 */
export function hasStagedLayoutChanges(layout?: ClusterLayout | null): boolean {
  if (!layout) return false;
  const roleChanges = Array.isArray(layout.stagedRoleChanges)
    ? layout.stagedRoleChanges.length
    : 0;
  const hasParamChange = layout.stagedParameters != null;
  return roleChanges > 0 || hasParamChange;
}

/**
 * Human-readable summary for the Cluster Layout Version card, handling role changes,
 * layout parameter changes, or both without showing "0 role change(s) staged".
 */
export function formatStagedLayoutSummary(layout?: ClusterLayout | null): string {
  if (!layout) return "No staged changes";
  const roleCount = Array.isArray(layout.stagedRoleChanges)
    ? layout.stagedRoleChanges.length
    : 0;
  const hasParamChange = layout.stagedParameters != null;
  if (roleCount > 0 && hasParamChange) {
    return `${roleCount} role change(s) & parameters staged`;
  }
  if (roleCount > 0) {
    return `${roleCount} role change(s) staged`;
  }
  if (hasParamChange) {
    return "Layout parameters staged";
  }
  return "No staged changes";
}

export function isPreviewLayoutError(
  res: PreviewClusterLayoutResponse | null | undefined
): res is { error: string } {
  return Boolean(res && "error" in res && typeof res.error === "string");
}

export interface LayoutComputationSummary {
  usableRatioPercent: number;
  partitionSizeChanged: boolean;
  hasWarnings: boolean;
  warnings: string[];
  zoneCount: number;
  nodeCount: number;
  totalMovedPartitions: number | null;
}

export function summarizeLayoutComputation(stat: ComputationStat): LayoutComputationSummary {
  const usableRatioPercent =
    stat.totalCapacity > 0
      ? Math.min(100, Math.max(0, (stat.usableCapacity / stat.totalCapacity) * 100))
      : 0;
  const partitionSizeChanged =
    typeof stat.previousPartitionSize === "number" &&
    stat.previousPartitionSize !== stat.partitionSize;

  const warnings: string[] = [];
  if (stat.lowPartitionSize) {
    warnings.push(
      "Partition size is very small. Consider increasing node capacities or adjusting replication settings."
    );
  }
  if (stat.lowUsableCapacity) {
    warnings.push(
      "Low usable capacity efficiency: raw node capacities are imbalanced across zones and cannot be fully utilized."
    );
  }

  const zones = Array.isArray(stat.zones) ? stat.zones : [];
  const nodeCount = zones.reduce(
    (sum, z) => sum + (Array.isArray(z.nodes) ? z.nodes.length : 0),
    0
  );

  return {
    usableRatioPercent,
    partitionSizeChanged,
    hasWarnings: warnings.length > 0,
    warnings,
    zoneCount: zones.length,
    nodeCount,
    totalMovedPartitions:
      typeof stat.totalMovedPartitions === "number" ? stat.totalMovedPartitions : null,
  };
}

export interface PartitionUsageSummary {
  total: number;
  available: number;
  used: number;
  usedPercent: number;
}

export function computePartitionUsage(
  partition?: DiskPartitionSpace | null
): PartitionUsageSummary | null {
  if (
    !partition ||
    typeof partition.total !== "number" ||
    !Number.isFinite(partition.total) ||
    partition.total <= 0 ||
    typeof partition.available !== "number" ||
    !Number.isFinite(partition.available) ||
    partition.available < 0
  ) {
    return null;
  }
  const available = Math.max(0, Math.min(partition.total, partition.available));
  const used = Math.max(0, partition.total - available);
  const usedPercent = (used / partition.total) * 100;
  return { total: partition.total, available, used, usedPercent };
}

/**
 * Detects Garage v2.4.0+ (#1498) aliased bucket entries that carry zero S3 permissions
 * (`read: false, write: false, owner: false`) while still having local aliases attached.
 */
export function isZeroPermissionAliasedBucket(entry?: {
  localAliases?: string[] | null;
  bucketLocalAliases?: string[] | null;
  permissions?: { read?: boolean; write?: boolean; owner?: boolean } | null;
} | null): boolean {
  if (!entry) return false;
  const aliases = Array.isArray(entry.localAliases)
    ? entry.localAliases
    : Array.isArray(entry.bucketLocalAliases)
      ? entry.bucketLocalAliases
      : [];
  if (aliases.length === 0) return false;
  const perms = entry.permissions;
  return !perms?.read && !perms?.write && !perms?.owner;
}

export type StagedRoleChangeKind = "added" | "modified" | "removed";

export interface StagedRoleDiffItem {
  id: string;
  kind: StagedRoleChangeKind;
  demotedToGateway: boolean;
  previousZone: string | null;
  nextZone: string | null;
  previousCapacity: number | null;
  nextCapacity: number | null;
  previousTags: string[];
  nextTags: string[];
}

export interface StagedParameterDiffItem {
  key: string;
  label: string;
  previousValue: string;
  nextValue: string;
}

export interface StagedLayoutDiffSummary {
  currentVersion: number;
  nextVersion: number;
  items: StagedRoleDiffItem[];
  addedCount: number;
  modifiedCount: number;
  removedCount: number;
  demotedToGatewayCount: number;
  hasParameterChanges: boolean;
  parameterChanges: StagedParameterDiffItem[];
}

function formatZoneRedundancyValue(val: unknown): string {
  if (val === "maximum") return "Maximum (all zones)";
  if (typeof val === "number") return `At least ${val} zone(s)`;
  if (val && typeof val === "object" && "atLeast" in val) {
    const n = (val as { atLeast?: unknown }).atLeast;
    if (typeof n === "number") return `At least ${n} zone(s)`;
  }
  if (val == null) return "Default";
  return JSON.stringify(val);
}

export function formatLayoutParameterValue(key: string, val: unknown): string {
  if (key === "zoneRedundancy") {
    return formatZoneRedundancyValue(val);
  }
  if (val == null) return "Default";
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  return JSON.stringify(canonicalizeJsonValue(val));
}

function formatLayoutParameterLabel(key: string): string {
  if (key === "zoneRedundancy") return "Zone Redundancy";
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/^./, (c) => c.toUpperCase());
}

/**
 * Builds a structured diff of staged role and parameter changes relative to the active layout
 * so operators can explicitly review added, modified, gateway-demoted, and removed storage nodes
 * as well as layout parameter updates before applying.
 */
export function summarizeStagedLayoutDiff(
  layout?: ClusterLayout | null
): StagedLayoutDiffSummary {
  const currentVersion = layout?.version ?? 0;
  const rolesById = new Map(
    (Array.isArray(layout?.roles) ? layout.roles : []).map((r) => [String(r.id), r])
  );
  const stagedChanges = Array.isArray(layout?.stagedRoleChanges)
    ? layout.stagedRoleChanges
    : [];

  const items: StagedRoleDiffItem[] = [];
  let addedCount = 0;
  let modifiedCount = 0;
  let removedCount = 0;
  let demotedToGatewayCount = 0;

  for (const change of stagedChanges) {
    const id = String(change.id);
    const existing = rolesById.get(id);
    if (change.remove) {
      removedCount += 1;
      items.push({
        id,
        kind: "removed",
        demotedToGateway: false,
        previousZone: existing?.zone ?? null,
        nextZone: null,
        previousCapacity: existing?.capacity ?? null,
        nextCapacity: null,
        previousTags: Array.isArray(existing?.tags) ? [...existing.tags] : [],
        nextTags: [],
      });
    } else if (!existing) {
      addedCount += 1;
      items.push({
        id,
        kind: "added",
        demotedToGateway: false,
        previousZone: null,
        nextZone: change.zone ?? null,
        previousCapacity: null,
        nextCapacity: change.capacity ?? null,
        previousTags: [],
        nextTags: Array.isArray(change.tags) ? [...change.tags] : [],
      });
    } else {
      modifiedCount += 1;
      const previousCapacity = existing.capacity ?? null;
      const nextCapacity =
        change.capacity !== undefined ? change.capacity : previousCapacity;
      const demotedToGateway = previousCapacity !== null && nextCapacity === null;
      if (demotedToGateway) {
        demotedToGatewayCount += 1;
      }
      items.push({
        id,
        kind: "modified",
        demotedToGateway,
        previousZone: existing.zone ?? null,
        nextZone: change.zone ?? existing.zone ?? null,
        previousCapacity,
        nextCapacity,
        previousTags: Array.isArray(existing.tags) ? [...existing.tags] : [],
        nextTags: Array.isArray(change.tags)
          ? [...change.tags]
          : Array.isArray(existing.tags)
            ? [...existing.tags]
            : [],
      });
    }
  }

  // Order: removed first, then storage->gateway demotions, then other modifications, then added
  const getRank = (item: StagedRoleDiffItem): number => {
    if (item.kind === "removed") return 0;
    if (item.demotedToGateway) return 1;
    if (item.kind === "modified") return 2;
    return 3;
  };
  items.sort((a, b) => getRank(a) - getRank(b) || a.id.localeCompare(b.id));

  const parameterChanges: StagedParameterDiffItem[] = [];
  if (layout?.stagedParameters && typeof layout.stagedParameters === "object") {
    const currentParams = (layout.parameters ?? {}) as Record<string, unknown>;
    const stagedParams = layout.stagedParameters as Record<string, unknown>;
    for (const key of Object.keys(stagedParams).sort()) {
      parameterChanges.push({
        key,
        label: formatLayoutParameterLabel(key),
        previousValue: formatLayoutParameterValue(key, currentParams[key]),
        nextValue: formatLayoutParameterValue(key, stagedParams[key]),
      });
    }
  }

  return {
    currentVersion,
    nextVersion: currentVersion + 1,
    items,
    addedCount,
    modifiedCount,
    removedCount,
    demotedToGatewayCount,
    hasParameterChanges: layout?.stagedParameters != null,
    parameterChanges,
  };
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = canonicalizeJsonValue(obj[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Produces a deterministic snapshot of staged layout changes (role changes + staged parameters)
 * so we can detect if another admin modified/reverted staged changes between Preview and Apply/Revert.
 */
export function serializeStagedLayoutSnapshot(layout?: ClusterLayout | null): string {
  const roles = Array.isArray(layout?.stagedRoleChanges)
    ? [...layout.stagedRoleChanges]
        .map((r) => ({
          id: String(r.id),
          remove: Boolean(r.remove),
          zone: r.remove ? null : r.zone ?? null,
          capacity: r.remove ? null : r.capacity ?? null,
          tags: r.remove ? [] : Array.isArray(r.tags) ? [...r.tags] : [],
        }))
        .sort((a, b) => a.id.localeCompare(b.id))
    : [];
  const params = canonicalizeJsonValue(layout?.stagedParameters ?? null);
  return JSON.stringify({ roles, params });
}

function serializeNormalizedRoles(
  roles: Array<{ id: string; zone?: string | null; capacity?: number | null; tags?: string[] | null }>
): string {
  return JSON.stringify(
    [...roles]
      .map((r) => ({
        id: String(r.id),
        zone: r.zone ?? "",
        capacity: r.capacity ?? null,
        tags: Array.isArray(r.tags) ? [...r.tags] : [],
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
  );
}

/**
 * Checks whether a preview response's `newLayout` matches the expected version and resulting
 * role assignments computed from `beforeLayout.roles` + `beforeLayout.stagedRoleChanges`.
 */
export function doesPreviewNewLayoutMatchStaged(
  beforeLayout: ClusterLayout,
  newLayout: ClusterLayout
): boolean {
  if (newLayout.version !== beforeLayout.version + 1) {
    return false;
  }

  const expectedById = new Map<
    string,
    { id: string; zone: string; capacity: number | null; tags: string[] }
  >();
  for (const r of Array.isArray(beforeLayout.roles) ? beforeLayout.roles : []) {
    expectedById.set(String(r.id), {
      id: String(r.id),
      zone: r.zone ?? "",
      capacity: r.capacity ?? null,
      tags: Array.isArray(r.tags) ? [...r.tags] : [],
    });
  }

  for (const change of Array.isArray(beforeLayout.stagedRoleChanges)
    ? beforeLayout.stagedRoleChanges
    : []) {
    const id = String(change.id);
    if (change.remove) {
      expectedById.delete(id);
    } else {
      const existing = expectedById.get(id);
      expectedById.set(id, {
        id,
        zone: change.zone ?? existing?.zone ?? "",
        capacity:
          change.capacity !== undefined ? change.capacity : (existing?.capacity ?? null),
        tags: Array.isArray(change.tags)
          ? [...change.tags]
          : existing
            ? [...existing.tags]
            : [],
      });
    }
  }

  const expectedRoles = Array.from(expectedById.values());
  const actualRoles = Array.isArray(newLayout.roles) ? newLayout.roles : [];
  if (serializeNormalizedRoles(expectedRoles) !== serializeNormalizedRoles(actualRoles)) {
    return false;
  }

  // Verify layout parameters match stagedParameters (or unchanged beforeLayout.parameters)
  if (beforeLayout.stagedParameters != null && typeof beforeLayout.stagedParameters === "object") {
    if (!newLayout.parameters || typeof newLayout.parameters !== "object") {
      return false;
    }
    const stagedParams = beforeLayout.stagedParameters as Record<string, unknown>;
    const actualParams = newLayout.parameters as Record<string, unknown>;
    for (const [key, expectedVal] of Object.entries(stagedParams)) {
      if (
        JSON.stringify(canonicalizeJsonValue(actualParams[key])) !==
        JSON.stringify(canonicalizeJsonValue(expectedVal))
      ) {
        return false;
      }
    }
  } else if (beforeLayout.parameters != null && newLayout.parameters != null) {
    if (
      JSON.stringify(canonicalizeJsonValue(beforeLayout.parameters)) !==
      JSON.stringify(canonicalizeJsonValue(newLayout.parameters))
    ) {
      return false;
    }
  }

  return true;
}

export type VerifiedLayoutPreviewOutcome =
  | {
      status: "ok";
      response: PreviewClusterLayoutResponse;
      baselineVersion: number;
      stagedSnapshot: string;
      stagedDiff: StagedLayoutDiffSummary;
      latestLayout: ClusterLayout;
    }
  | { status: "empty"; latestLayout: ClusterLayout }
  | { status: "stale"; reason: string; latestLayout: ClusterLayout };

/**
 * Generates a verified layout preview by capturing the staged snapshot before Preview,
 * verifying the returned `newLayout` matches the staged roles, and re-fetching the layout
 * after Preview to reject concurrent staged modifications under the same layout version.
 */
export async function executeVerifiedLayoutPreview(params: {
  fetchLatestLayout: () => Promise<ClusterLayout>;
  previewClusterLayout: () => Promise<PreviewClusterLayoutResponse>;
}): Promise<VerifiedLayoutPreviewOutcome> {
  const beforeLayout = await params.fetchLatestLayout();
  if (!hasStagedLayoutChanges(beforeLayout)) {
    return { status: "empty", latestLayout: beforeLayout };
  }

  const baselineVersion = beforeLayout.version;
  const stagedSnapshot = serializeStagedLayoutSnapshot(beforeLayout);
  const stagedDiff = summarizeStagedLayoutDiff(beforeLayout);

  const response = await params.previewClusterLayout();
  const afterLayout = await params.fetchLatestLayout();

  if (
    afterLayout.version !== baselineVersion ||
    serializeStagedLayoutSnapshot(afterLayout) !== stagedSnapshot
  ) {
    return {
      status: "stale",
      reason:
        "Staged cluster layout changed while generating preview. Latest layout has been reloaded — please preview again.",
      latestLayout: afterLayout,
    };
  }

  if (
    !isPreviewLayoutError(response) &&
    !doesPreviewNewLayoutMatchStaged(beforeLayout, response.newLayout)
  ) {
    return {
      status: "stale",
      reason:
        "Preview result did not match the current staged cluster layout. Please preview again.",
      latestLayout: afterLayout,
    };
  }

  return {
    status: "ok",
    response,
    baselineVersion,
    stagedSnapshot,
    stagedDiff,
    latestLayout: afterLayout,
  };
}

export type VerifiedLayoutApplyOutcome =
  | { status: "ok"; result: ApplyClusterLayoutResponse }
  | { status: "cancelled" }
  | { status: "stale"; reason: string; latestLayout?: ClusterLayout };

/**
 * Re-fetches the latest cluster layout before applying a previewed layout version, ensuring:
 * 1. Cancellation during pre-apply verification aborts cleanly without sending ApplyClusterLayout.
 * 2. Both layout version AND staged changes still match what the operator previewed.
 */
export async function executeVerifiedLayoutApply(params: {
  expectedCurrentVersion: number;
  expectedStagedSnapshot: string;
  signal?: AbortSignal;
  fetchLatestLayout: (signal?: AbortSignal) => Promise<ClusterLayout>;
  applyClusterLayout: (targetVersion: number) => Promise<ApplyClusterLayoutResponse>;
}): Promise<VerifiedLayoutApplyOutcome> {
  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  let latestLayout: ClusterLayout;
  try {
    latestLayout = await params.fetchLatestLayout(params.signal);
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

  if (latestLayout.version !== params.expectedCurrentVersion) {
    return {
      status: "stale",
      reason: `Cluster layout version changed from v${params.expectedCurrentVersion} to v${latestLayout.version} while the preview was open. Please preview again.`,
      latestLayout,
    };
  }

  if (!hasStagedLayoutChanges(latestLayout)) {
    return {
      status: "stale",
      reason: "Staged layout changes were already applied or reverted by another session.",
      latestLayout,
    };
  }

  if (serializeStagedLayoutSnapshot(latestLayout) !== params.expectedStagedSnapshot) {
    return {
      status: "stale",
      reason:
        "Staged layout changes were modified by another session since this preview was generated. Please preview again before applying.",
      latestLayout,
    };
  }

  if (params.signal?.aborted) {
    return { status: "cancelled" };
  }

  const result = await params.applyClusterLayout(params.expectedCurrentVersion + 1);
  return { status: "ok", result };
}

export type VerifiedLayoutRevertOutcome =
  | { status: "ok"; layout: ClusterLayout }
  | { status: "stale"; reason: string; latestLayout: ClusterLayout };

/**
 * Re-fetches the latest cluster layout before calling RevertClusterLayout so an operator
 * does not blindly revert newer staged changes created by another session.
 */
export async function executeVerifiedLayoutRevert(params: {
  expectedCurrentVersion: number;
  expectedStagedSnapshot: string;
  fetchLatestLayout: () => Promise<ClusterLayout>;
  revertClusterLayout: () => Promise<ClusterLayout>;
}): Promise<VerifiedLayoutRevertOutcome> {
  const latestLayout = await params.fetchLatestLayout();

  if (latestLayout.version !== params.expectedCurrentVersion) {
    return {
      status: "stale",
      reason: `Cluster layout version changed from v${params.expectedCurrentVersion} to v${latestLayout.version}. Latest layout has been reloaded — please review before reverting.`,
      latestLayout,
    };
  }

  if (!hasStagedLayoutChanges(latestLayout)) {
    return {
      status: "stale",
      reason: "Staged layout changes were already applied or reverted by another session.",
      latestLayout,
    };
  }

  if (serializeStagedLayoutSnapshot(latestLayout) !== params.expectedStagedSnapshot) {
    return {
      status: "stale",
      reason:
        "Staged layout changes were modified by another session. Latest layout has been reloaded — please review before reverting.",
      latestLayout,
    };
  }

  const layout = await params.revertClusterLayout();
  return { status: "ok", layout };
}
