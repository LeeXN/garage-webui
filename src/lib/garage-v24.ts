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
  if (!partition || typeof partition.total !== "number" || partition.total <= 0) {
    return null;
  }
  const available = Math.max(0, Math.min(partition.total, partition.available ?? 0));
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

/**
 * Produces a deterministic snapshot of staged layout changes (role changes + staged parameters)
 * so we can detect if another admin modified/reverted staged changes between Preview and Apply.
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
  const params = layout?.stagedParameters ?? null;
  return JSON.stringify({ roles, params });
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
