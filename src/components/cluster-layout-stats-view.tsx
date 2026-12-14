"use client"

import { AlertTriangle } from "lucide-react"
import type { ComputationStat } from "@/hooks/use-garage"
import { summarizeLayoutComputation } from "@/lib/garage-v24"
import { formatCapacity } from "@/lib/utils"
import { Badge } from "@/components/ui/badge"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"

interface ClusterLayoutStatsViewProps {
  statistics?: ComputationStat | null
  message?: string[] | null
  variant?: "preview" | "applied"
}

export function ClusterLayoutStatsView({
  statistics,
  message,
  variant = "preview",
}: ClusterLayoutStatsViewProps) {
  if (!statistics) {
    if (message && message.length > 0) {
      return (
        <pre className="text-xs font-mono bg-muted p-3 rounded overflow-x-auto whitespace-pre-wrap max-h-[360px]">
          {message.join("\n")}
        </pre>
      )
    }
    return (
      <div className="text-sm text-muted-foreground">
        No layout computation statistics returned by Garage.
      </div>
    )
  }

  const summary = summarizeLayoutComputation(statistics)

  return (
    <div className="space-y-4">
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
                ? `${summary.totalMovedPartitions} partition(s) ${variant === "applied" ? "moved" : "to move"}`
                : "Initial layout"}
          </div>
        </div>
      </div>

      {summary.totalMovedPartitions !== null && summary.partitionSizeChanged && (
        <div className="text-xs text-muted-foreground">
          {variant === "applied" ? "Partitions transferred:" : "Partitions to transfer:"}{" "}
          <strong>{summary.totalMovedPartitions}</strong>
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
    </div>
  )
}
