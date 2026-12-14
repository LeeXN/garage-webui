"use client"

import { AlertTriangle, Info } from "lucide-react"
import type { ComputationStat } from "@/hooks/use-garage"
import {
  summarizeLayoutComputation,
  type StagedLayoutDiffSummary,
} from "@/lib/garage-v24"
import { formatCapacity } from "@/lib/utils"
import { Badge } from "@/components/ui/badge"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"

interface ClusterLayoutStatsViewProps {
  statistics?: ComputationStat | null
  message?: string[] | null
  stagedDiff?: StagedLayoutDiffSummary | null
  nodeHostnames?: Record<string, string>
  variant?: "preview" | "applied"
}

function formatRoleCapacity(capacity: number | null): string {
  return typeof capacity === "number" ? formatCapacity(capacity) : "Gateway"
}

export function ClusterLayoutStatsView({
  statistics,
  message,
  stagedDiff,
  nodeHostnames,
  variant = "preview",
}: ClusterLayoutStatsViewProps) {
  const summary = statistics ? summarizeLayoutComputation(statistics) : null
  const hasDiffItems = Boolean(stagedDiff && (stagedDiff.items.length > 0 || stagedDiff.hasParameterChanges))
  const removedCount = stagedDiff?.removedCount ?? 0
  const demotedCount = stagedDiff?.demotedToGatewayCount ?? 0
  const hasStorageRoleExit = removedCount > 0 || demotedCount > 0

  const storageExitHeadline = (() => {
    if (removedCount > 0 && demotedCount > 0) {
      return variant === "applied"
        ? `${removedCount} storage node(s) removed and ${demotedCount} converted to gateway`
        : `${removedCount} storage node(s) will be removed and ${demotedCount} converted to gateway`
    }
    if (removedCount > 0) {
      return variant === "applied"
        ? `${removedCount} storage node(s) removed from layout`
        : `${removedCount} storage node(s) will be removed from layout`
    }
    return variant === "applied"
      ? `${demotedCount} storage node(s) converted to gateway (no storage role)`
      : `${demotedCount} storage node(s) will be converted to gateway (no storage role)`
  })()

  return (
    <div className="space-y-4">
      {variant === "applied" && (
        <div className="rounded-md border border-blue-500/40 bg-blue-500/10 p-3 text-xs text-blue-900 dark:text-blue-200 flex items-start gap-2">
          <Info className="h-4 w-4 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <div className="font-semibold">
              Data synchronization may still be in progress
            </div>
            <div>
              Applying the layout commits the new partition assignment plan; Garage performs background
              rebalancing asynchronously. Monitor node <strong>Draining</strong> status and{" "}
              <strong>Resync Queue</strong> before shutting down or wiping any removed nodes.
            </div>
          </div>
        </div>
      )}

      {hasStorageRoleExit && (
        <div className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-xs text-destructive flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <div className="font-semibold">{storageExitHeadline}</div>
            <div>
              {variant === "applied"
                ? "Do not shut down or wipe affected nodes until Garage finishes draining and resynchronizing all partitions."
                : "After applying this layout, wait for data synchronization and node draining to complete before shutting down or wiping affected nodes."}
            </div>
          </div>
        </div>
      )}

      {hasDiffItems && stagedDiff && (
        <div className="rounded-md border overflow-hidden">
          <div className="bg-muted/50 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="font-semibold">
              Staged Role Changes (v{stagedDiff.currentVersion} → v{stagedDiff.nextVersion})
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {stagedDiff.removedCount > 0 && (
                <Badge variant="destructive" className="text-[10px]">
                  -{stagedDiff.removedCount} removed
                </Badge>
              )}
              {stagedDiff.demotedToGatewayCount > 0 && (
                <Badge variant="destructive" className="text-[10px]">
                  {stagedDiff.demotedToGatewayCount} → gateway
                </Badge>
              )}
              {stagedDiff.modifiedCount > 0 && (
                <Badge
                  variant="outline"
                  className="text-[10px] border-amber-500/60 text-amber-700 dark:text-amber-400"
                >
                  ~{stagedDiff.modifiedCount} modified
                </Badge>
              )}
              {stagedDiff.addedCount > 0 && (
                <Badge
                  variant="outline"
                  className="text-[10px] border-green-500/60 text-green-700 dark:text-green-400"
                >
                  +{stagedDiff.addedCount} added
                </Badge>
              )}
              {stagedDiff.hasParameterChanges && (
                <Badge variant="secondary" className="text-[10px]">
                  Parameters updated
                </Badge>
              )}
            </div>
          </div>
          {stagedDiff.items.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="text-xs">Node</TableHead>
                  <TableHead className="text-xs">Change</TableHead>
                  <TableHead className="text-xs">Zone</TableHead>
                  <TableHead className="text-xs text-right">Capacity</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {stagedDiff.items.map((item) => {
                  const hostname = nodeHostnames?.[item.id]
                  const zoneText =
                    item.kind === "removed"
                      ? item.previousZone || "-"
                      : item.kind === "added"
                        ? item.nextZone || "-"
                        : item.previousZone !== item.nextZone
                          ? `${item.previousZone || "-"} → ${item.nextZone || "-"}`
                          : item.nextZone || "-"
                  const capacityText =
                    item.kind === "removed"
                      ? formatRoleCapacity(item.previousCapacity)
                      : item.kind === "added"
                        ? formatRoleCapacity(item.nextCapacity)
                        : item.previousCapacity !== item.nextCapacity
                          ? `${formatRoleCapacity(item.previousCapacity)} → ${formatRoleCapacity(item.nextCapacity)}`
                          : formatRoleCapacity(item.nextCapacity)
                  return (
                    <TableRow
                      key={item.id}
                      className={
                        item.kind === "removed" || item.demotedToGateway
                          ? "bg-destructive/5"
                          : undefined
                      }
                    >
                      <TableCell className="text-xs">
                        <div className="font-mono">{item.id.substring(0, 16)}...</div>
                        {hostname && hostname !== "-" && (
                          <div className="text-[11px] text-muted-foreground">{hostname}</div>
                        )}
                      </TableCell>
                      <TableCell className="text-xs">
                        {item.kind === "removed" ? (
                          <Badge variant="destructive" className="text-[10px]">
                            Remove
                          </Badge>
                        ) : item.demotedToGateway ? (
                          <Badge variant="destructive" className="text-[10px]">
                            Storage → Gateway
                          </Badge>
                        ) : item.kind === "added" ? (
                          <Badge
                            variant="outline"
                            className="text-[10px] border-green-500/60 text-green-700 dark:text-green-400"
                          >
                            Add
                          </Badge>
                        ) : (
                          <Badge
                            variant="outline"
                            className="text-[10px] border-amber-500/60 text-amber-700 dark:text-amber-400"
                          >
                            Modify
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-xs">{zoneText}</TableCell>
                      <TableCell className="text-right font-mono text-xs">{capacityText}</TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          )}
          {stagedDiff.parameterChanges.length > 0 && (
            <div className={stagedDiff.items.length > 0 ? "border-t" : undefined}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-xs">Layout Parameter</TableHead>
                    <TableHead className="text-xs">Current</TableHead>
                    <TableHead className="text-xs text-right">Target</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {stagedDiff.parameterChanges.map((p) => (
                    <TableRow key={p.key}>
                      <TableCell className="text-xs font-medium">{p.label}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{p.previousValue}</TableCell>
                      <TableCell className="text-xs text-right font-mono">{p.nextValue}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      )}

      {!statistics || !summary ? (
        message && message.length > 0 ? (
          <pre className="text-xs font-mono bg-muted p-3 rounded overflow-x-auto whitespace-pre-wrap max-h-[360px]">
            {message.join("\n")}
          </pre>
        ) : (
          <div className="text-sm text-muted-foreground">
            No layout computation statistics returned by Garage.
          </div>
        )
      ) : (
        <>
          {summary.hasWarnings && (
            <div className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200 space-y-1">
              <div className="flex items-center gap-1.5 font-semibold">
                <AlertTriangle className="h-4 w-4 shrink-0" /> Layout Warnings
              </div>
              <ul className="list-disc list-inside space-y-0.5">
                {summary.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Effective Capacity</div>
              <div className="text-lg font-bold">{formatCapacity(statistics.effectiveCapacity)}</div>
              <div className="text-[11px] text-muted-foreground">
                {statistics.replicationFactor}x replication · {statistics.effectiveZoneRedundancy} zone(s)
              </div>
            </div>
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Usable / Total Raw</div>
              <div className="text-lg font-bold">{summary.usableRatioPercent.toFixed(1)}%</div>
              <div className="text-[11px] text-muted-foreground">
                {formatCapacity(statistics.usableCapacity)} / {formatCapacity(statistics.totalCapacity)}
              </div>
            </div>
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Partition Size</div>
              <div className="text-lg font-bold">{formatCapacity(statistics.partitionSize)}</div>
              <div className="text-[11px] text-muted-foreground">
                {summary.partitionSizeChanged && typeof statistics.previousPartitionSize === "number"
                  ? `was ${formatCapacity(statistics.previousPartitionSize)}`
                  : summary.totalMovedPartitions !== null
                    ? variant === "applied"
                      ? `${summary.totalMovedPartitions} partition(s) scheduled for reassignment`
                      : `${summary.totalMovedPartitions} partition(s) to reassign`
                    : "Initial layout"}
              </div>
            </div>
          </div>

          {summary.totalMovedPartitions !== null && summary.partitionSizeChanged && (
            <div className="text-xs text-muted-foreground">
              Planned partition transfers: <strong>{summary.totalMovedPartitions}</strong>
            </div>
          )}

          <div className="space-y-3">
            {(statistics.zones || []).map((zone) => {
              const zoneRatio =
                zone.totalCapacity > 0
                  ? ((zone.usableCapacity / zone.totalCapacity) * 100).toFixed(1)
                  : "0.0"
              return (
                <div key={zone.name} className="rounded-md border overflow-hidden">
                  <div className="bg-muted/50 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="font-semibold flex items-center gap-2">
                      <span>Zone: {zone.name}</span>
                      <Badge variant="outline" className="text-[10px]">
                        {zone.uniquePartitions} unique / {zone.totalReplicatedPartitions} total partitions
                      </Badge>
                    </div>
                    <div className="text-muted-foreground">
                      Usable: {formatCapacity(zone.usableCapacity)} / {formatCapacity(zone.totalCapacity)} ({zoneRatio}%)
                    </div>
                  </div>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-xs">Node ID</TableHead>
                        <TableHead className="text-xs">Tags</TableHead>
                        <TableHead className="text-xs text-right">Partitions</TableHead>
                        <TableHead className="text-xs text-right">New</TableHead>
                        <TableHead className="text-xs text-right">Usable / Raw</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(zone.nodes || []).map((n) => (
                        <TableRow key={n.id}>
                          <TableCell className="font-mono text-xs">{n.id.substring(0, 16)}...</TableCell>
                          <TableCell className="text-xs">
                            {n.tags && n.tags.length > 0 ? n.tags.join(", ") : "-"}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs">{n.storedPartitions}</TableCell>
                          <TableCell className="text-right font-mono text-xs">
                            {n.newPartitions > 0 ? (
                              <span className="text-amber-600 dark:text-amber-400">+{n.newPartitions}</span>
                            ) : (
                              "0"
                            )}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs">
                            {formatCapacity(n.usableCapacity)} / {formatCapacity(n.totalCapacity)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}
