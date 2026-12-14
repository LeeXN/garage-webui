"use client"

import {
  useClusterStatus,
  useClusterLayout,
  usePreviewClusterLayout,
  useApplyClusterLayout,
  useRevertClusterLayout,
  useConnectNode,
  useUpdateNodeRole,
  useNodeStatistics,
  type ApplyClusterLayoutResponse,
  type ClusterLayout,
  type NodeStatistics,
  type PreviewClusterLayoutResponse,
} from "@/hooks/use-garage"
import { useQueryClient } from "@tanstack/react-query"
import { garageFetch } from "@/lib/api-client"
import { ClusterLayoutStatsView } from "@/components/cluster-layout-stats-view"
import {
  computePartitionUsage,
  executeVerifiedLayoutApply,
  executeVerifiedLayoutPreview,
  executeVerifiedLayoutRevert,
  formatStagedLayoutSummary,
  hasStagedLayoutChanges,
  isPreviewLayoutError,
  serializeStagedLayoutSnapshot,
  summarizeStagedLayoutDiff,
  type StagedLayoutDiffSummary,
} from "@/lib/garage-v24"
import {
  formatConnectionParameters,
  mergeNodeResyncQueueLen,
} from "@/lib/garage-v25"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle, CardDescription, CardFooter } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Server, Activity, Save, Plus, Edit2, Trash2, BarChart3, Eye, RotateCcw, AlertTriangle } from "lucide-react"
import { formatCapacity } from "@/lib/utils"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"

export default function ClusterPage() {
  const queryClient = useQueryClient()
  const { data: status } = useClusterStatus()
  const { data: layout, isLoading: isLayoutLoading } = useClusterLayout()
  const { data: nodeStatsRes } = useNodeStatistics("*")
  const previewLayout = usePreviewClusterLayout()
  const applyLayout = useApplyClusterLayout()
  const revertLayout = useRevertClusterLayout()
  const connectNode = useConnectNode()
  const updateNodeRole = useUpdateNodeRole()

  const [newNodeAddr, setNewNodeAddr] = useState("")
  const [editingNode, setEditingNode] = useState<any>(null)
  const [editZone, setEditZone] = useState("")
  const [editCapacity, setEditCapacity] = useState("")
  const [editTags, setEditTags] = useState("")
  const [statsNodeId, setStatsNodeId] = useState<string | null>(null)
  type LayoutOp = "preview" | "verifying-apply" | "applying" | "reverting" | "updating" | null
  const [previewState, setPreviewState] = useState<{
    response: PreviewClusterLayoutResponse
    baselineVersion: number
    stagedSnapshot: string
    stagedDiff: StagedLayoutDiffSummary
  } | null>(null)
  const [appliedState, setAppliedState] = useState<{
    response: ApplyClusterLayoutResponse
    stagedDiff: StagedLayoutDiffSummary
  } | null>(null)
  const [activeLayoutOp, setActiveLayoutOp] = useState<LayoutOp>(null)
  const layoutOpInFlightRef = useRef<LayoutOp>(null)
  const applyVerifyAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => {
      applyVerifyAbortRef.current?.abort()
    }
  }, [])

  const isPreviewBusy = activeLayoutOp === "preview" || previewLayout.isPending
  const isVerifyingApply = activeLayoutOp === "verifying-apply"
  const isApplyWriteInFlight = activeLayoutOp === "applying" || applyLayout.isPending
  const isRevertBusy = activeLayoutOp === "reverting" || revertLayout.isPending
  const isUpdatingRole = activeLayoutOp === "updating" || updateNodeRole.isPending
  const isLayoutBusy =
    activeLayoutOp !== null ||
    previewLayout.isPending ||
    applyLayout.isPending ||
    revertLayout.isPending ||
    updateNodeRole.isPending
  const hasStaged = hasStagedLayoutChanges(layout)
  const previewResult = previewState?.response ?? null
  const appliedResult = appliedState?.response ?? null

  const handleConnectNode = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newNodeAddr) return
    try {
      await connectNode.mutateAsync(newNodeAddr)
      setNewNodeAddr("")
      toast.success("Node connected")
    } catch (error: any) {
      toast.error(error.message || "Failed to connect node")
    }
  }

  const handlePreviewLayout = async () => {
    if (!hasStaged || !layout || layoutOpInFlightRef.current || isLayoutBusy) return
    layoutOpInFlightRef.current = "preview"
    setActiveLayoutOp("preview")
    try {
      const outcome = await executeVerifiedLayoutPreview({
        fetchLatestLayout: () => garageFetch<ClusterLayout>("/v2/GetClusterLayout"),
        previewClusterLayout: () => previewLayout.mutateAsync(),
      })
      queryClient.setQueryData(["layout"], outcome.latestLayout)
      if (outcome.status === "empty") {
        toast.info("No staged layout changes to preview")
        return
      }
      if (outcome.status === "stale") {
        await queryClient.invalidateQueries({ queryKey: ["layout"] })
        toast.error(outcome.reason)
        return
      }
      setPreviewState({
        response: outcome.response,
        baselineVersion: outcome.baselineVersion,
        stagedSnapshot: outcome.stagedSnapshot,
        stagedDiff: outcome.stagedDiff,
      })
    } catch (error: any) {
      toast.error(error.message || "Failed to preview layout changes")
    } finally {
      if (layoutOpInFlightRef.current === "preview") {
        layoutOpInFlightRef.current = null
      }
      setActiveLayoutOp((prev) => (prev === "preview" ? null : prev))
    }
  }

  const handleClosePreviewDialog = () => {
    if (layoutOpInFlightRef.current === "applying" || isApplyWriteInFlight) return
    if (applyVerifyAbortRef.current) {
      applyVerifyAbortRef.current.abort()
      applyVerifyAbortRef.current = null
    }
    setPreviewState(null)
  }

  const handleRevertLayout = async () => {
    if (!hasStaged || !layout || layoutOpInFlightRef.current || isLayoutBusy) return
    const expectedCurrentVersion = layout.version
    const expectedStagedSnapshot = serializeStagedLayoutSnapshot(layout)
    if (!confirm("Revert all staged cluster layout changes?")) return
    if (layoutOpInFlightRef.current) return

    layoutOpInFlightRef.current = "reverting"
    setActiveLayoutOp("reverting")
    try {
      const outcome = await executeVerifiedLayoutRevert({
        expectedCurrentVersion,
        expectedStagedSnapshot,
        fetchLatestLayout: () => garageFetch<ClusterLayout>("/v2/GetClusterLayout"),
        revertClusterLayout: () => revertLayout.mutateAsync(),
      })
      if (outcome.status === "stale") {
        queryClient.setQueryData(["layout"], outcome.latestLayout)
        await queryClient.invalidateQueries({ queryKey: ["layout"] })
        setPreviewState(null)
        toast.error(outcome.reason)
        return
      }
      setPreviewState(null)
      toast.success("Staged layout changes reverted")
    } catch (error: any) {
      toast.error(error.message || "Failed to revert layout changes")
    } finally {
      if (layoutOpInFlightRef.current === "reverting") {
        layoutOpInFlightRef.current = null
      }
      setActiveLayoutOp((prev) => (prev === "reverting" ? null : prev))
    }
  }

  const handleApplyLayout = async (fromPreview?: {
    baselineVersion: number
    stagedSnapshot: string
    stagedDiff: StagedLayoutDiffSummary
  }) => {
    if (!layout || layoutOpInFlightRef.current || isLayoutBusy) return
    const baselineVersion = fromPreview?.baselineVersion ?? layout.version
    const stagedSnapshot = fromPreview?.stagedSnapshot ?? serializeStagedLayoutSnapshot(layout)
    const stagedDiff = fromPreview?.stagedDiff ?? summarizeStagedLayoutDiff(layout)

    // Warn before blind direct Apply if staged changes remove any storage node or demote one to gateway
    if (!fromPreview && (stagedDiff.removedCount > 0 || stagedDiff.demotedToGatewayCount > 0)) {
      const reasons: string[] = []
      if (stagedDiff.removedCount > 0) {
        reasons.push(`removes ${stagedDiff.removedCount} node(s)`)
      }
      if (stagedDiff.demotedToGatewayCount > 0) {
        reasons.push(`converts ${stagedDiff.demotedToGatewayCount} storage node(s) to gateway`)
      }
      const proceed = confirm(
        `Staged layout ${reasons.join(" and ")}. We recommend using "Preview Changes" first. Apply layout v${baselineVersion + 1} now?`
      )
      if (!proceed) return
      if (layoutOpInFlightRef.current) return
    }

    const controller = new AbortController()
    applyVerifyAbortRef.current = controller
    layoutOpInFlightRef.current = "verifying-apply"
    setActiveLayoutOp("verifying-apply")

    try {
      const outcome = await executeVerifiedLayoutApply({
        expectedCurrentVersion: baselineVersion,
        expectedStagedSnapshot: stagedSnapshot,
        signal: controller.signal,
        fetchLatestLayout: (signal) =>
          garageFetch<ClusterLayout>("/v2/GetClusterLayout", { signal }),
        applyClusterLayout: async (targetVersion) => {
          layoutOpInFlightRef.current = "applying"
          setActiveLayoutOp("applying")
          return applyLayout.mutateAsync(targetVersion)
        },
      })

      if (outcome.status === "cancelled") {
        return
      }
      if (outcome.status === "stale") {
        if (outcome.latestLayout) {
          queryClient.setQueryData(["layout"], outcome.latestLayout)
        }
        await queryClient.invalidateQueries({ queryKey: ["layout"] })
        setPreviewState(null)
        toast.error(outcome.reason)
        return
      }

      setPreviewState(null)
      setAppliedState({ response: outcome.result, stagedDiff })
      toast.success(
        `Layout v${outcome.result.layout?.version ?? baselineVersion + 1} applied (data synchronization may still be in progress)`
      )
    } catch (error: any) {
      if (controller.signal.aborted) return
      toast.error(error.message || "Failed to apply layout")
    } finally {
      if (applyVerifyAbortRef.current === controller) {
        applyVerifyAbortRef.current = null
      }
      if (
        layoutOpInFlightRef.current === "verifying-apply" ||
        layoutOpInFlightRef.current === "applying"
      ) {
        layoutOpInFlightRef.current = null
      }
      setActiveLayoutOp((prev) =>
        prev === "verifying-apply" || prev === "applying" ? null : prev
      )
    }
  }

  const openEditDialog = (role: any) => {
    if (layoutOpInFlightRef.current || isLayoutBusy) return
    setEditingNode(role)
    setEditZone(role.zone || "")
    setEditCapacity(role.capacity ? (role.capacity / (1024 * 1024 * 1024)).toString() : "")
    setEditTags(role.tags ? role.tags.join(", ") : "")
  }

  const handleUpdateNode = async () => {
    if (!editingNode || layoutOpInFlightRef.current || isLayoutBusy) return
    layoutOpInFlightRef.current = "updating"
    setActiveLayoutOp("updating")
    try {
      const capacityBytes = editCapacity ? parseFloat(editCapacity) * 1024 * 1024 * 1024 : null
      const tagsList = editTags.split(",").map(t => t.trim()).filter(Boolean)
      
      await updateNodeRole.mutateAsync({
        id: editingNode.id,
        zone: editZone,
        capacity: capacityBytes,
        tags: tagsList
      })
      setPreviewState(null)
      setEditingNode(null)
      toast.success("Changes staged. Use 'Preview Changes' to review before applying.")
    } catch (error: any) {
      toast.error(error.message || "Failed to update node role")
    } finally {
      if (layoutOpInFlightRef.current === "updating") {
        layoutOpInFlightRef.current = null
      }
      setActiveLayoutOp((prev) => (prev === "updating" ? null : prev))
    }
  }

  const handleDeleteNode = async (role: any) => {
    if (layoutOpInFlightRef.current || isLayoutBusy) return
    if (!confirm(`Are you sure you want to remove node ${role.id} from the layout? This change will be staged.`)) return
    if (layoutOpInFlightRef.current) return
    layoutOpInFlightRef.current = "updating"
    setActiveLayoutOp("updating")
    try {
      await updateNodeRole.mutateAsync({
        id: role.id,
        remove: true
      })
      setPreviewState(null)
      toast.success("Removal staged. Use 'Preview Changes' to review before applying.")
    } catch (error: any) {
      toast.error(error.message || "Failed to remove node")
    } finally {
      if (layoutOpInFlightRef.current === "updating") {
        layoutOpInFlightRef.current = null
      }
      setActiveLayoutOp((prev) => (prev === "updating" ? null : prev))
    }
  }

  if (isLayoutLoading) return <div>Loading...</div>

  // Merge current roles with staged changes for display
  const displayRoles = layout?.roles.map(role => {
    const staged = layout.stagedRoleChanges?.find((c: any) => c.id === role.id)
    if (staged) {
      if (staged.remove) {
        return { ...role, _status: "removed" }
      }
      return { ...role, ...staged, _status: "modified" }
    }
    return { ...role, _status: "unchanged" }
  }) || []

  layout?.stagedRoleChanges?.forEach((change: any) => {
    if (!displayRoles.find(r => r.id === change.id)) {
        displayRoles.push({ ...change, _status: "added" })
    }
  })

  const roleMap = new Map(displayRoles.map(r => [r.id, r]))
  const statusMap = new Map(status?.nodes.map(n => [n.id, n]) || [])
  const allNodeIds = Array.from(new Set([...roleMap.keys(), ...statusMap.keys()]))

  const mergedNodes = allNodeIds.map(id => {
    const statusNode = statusMap.get(id)
    const roleNode = roleMap.get(id)

    return {
      id,
      hostname: statusNode?.hostname || "-",
      addr: statusNode?.addr || "-",
      isUp: statusNode?.isUp,
      draining: Boolean(statusNode?.draining),
      resyncQueueLen: statusNode?.resyncQueueLen ?? null,
      connectionParameters: statusNode?.connectionParameters ?? null,
      zone: roleNode?.zone || "",
      capacity: roleNode?.capacity,
      tags: roleNode?.tags || [],
      _status: roleNode?._status || "unchanged",
      hasRole: !!roleNode,
      partitions: statusNode?.partitions,
      dataPartition: statusNode?.dataPartition,
      metadataPartition: statusNode?.metadataPartition || null,
    }
  }).sort((a, b) => {
      if (a._status !== 'unchanged' && b._status === 'unchanged') return -1
      if (a._status === 'unchanged' && b._status !== 'unchanged') return 1
      return a.id.localeCompare(b.id)
  })

  const nodeHostnames: Record<string, string> = Object.fromEntries(
    mergedNodes.map((n) => [n.id, n.hostname])
  )

  const garageVersion = status?.nodes?.[0]?.garageVersion || "-"
  const dbEngine = status?.nodes?.[0]?.dbEngine || "-"
  const connSources = mergedNodes
    .map((n) => {
      const params = formatConnectionParameters(n.connectionParameters)
      return params ? { nodeId: n.id, hostname: n.hostname, params } : null
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
  const primaryConnSource = connSources[0] ?? null
  const primaryConnParams = primaryConnSource?.params ?? null
  const hasMixedConnParams =
    connSources.length > 1 &&
    new Set(connSources.map((s) => JSON.stringify(s.params))).size > 1
  
  // Use the calculated redundancy (replication factor) from status
  let redundancyDisplay = status?.redundancy ? status.redundancy.toString() : "-"
  let redundancyTooltip = `Data is replicated ${status?.redundancy || 3} times.`

  // Add policy details to tooltip if available
  if (layout?.parameters?.zoneRedundancy) {
      const zr = layout.parameters.zoneRedundancy
      if (typeof zr === 'object' && 'atLeast' in zr) {
          redundancyTooltip += ` (Policy: At least ${zr.atLeast} zones)`
      } else if (zr === 'maximum') {
          redundancyTooltip += ` (Policy: All available zones)`
      }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-3xl font-bold tracking-tight">Cluster Management</h1>
      </div>

      <div className="grid gap-4 grid-cols-2 md:grid-cols-5">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Layout Version</CardTitle>
            <Activity className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{layout?.version}</div>
            <p className="text-xs text-muted-foreground">
              {formatStagedLayoutSummary(layout)}
            </p>
          </CardContent>
        </Card>
        <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">Nodes</CardTitle>
                <Server className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
                <div className="text-2xl font-bold">{status?.nodes.length || 0}</div>
            </CardContent>
        </Card>
        <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">Garage Version</CardTitle>
                <Activity className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
                <div className="text-2xl font-bold">{garageVersion}</div>
            </CardContent>
        </Card>
        <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">DB Engine</CardTitle>
                <Activity className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
                <div className="text-2xl font-bold">{dbEngine}</div>
            </CardContent>
        </Card>
        <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">Redundancy</CardTitle>
                <Activity className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
                <TooltipProvider>
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <div className="text-2xl font-bold capitalize cursor-help underline decoration-dotted underline-offset-4">{redundancyDisplay}</div>
                        </TooltipTrigger>
                        <TooltipContent>
                            <p>{redundancyTooltip}</p>
                        </TooltipContent>
                    </Tooltip>
                </TooltipProvider>
            </CardContent>
        </Card>
      </div>

      {primaryConnParams && primaryConnSource && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Client Connection Parameters</CardTitle>
            <CardDescription>
              Reported by node{" "}
              <span className="font-mono">
                {primaryConnSource.hostname && primaryConnSource.hostname !== "-" && primaryConnSource.hostname !== "(none)"
                  ? `${primaryConnSource.hostname} (${primaryConnSource.nodeId.substring(0, 12)}...)`
                  : `${primaryConnSource.nodeId.substring(0, 16)}...`}
              </span>{" "}
              for configuring S3 and K2V clients.
              {hasMixedConnParams
                ? " Other nodes report differing parameters — inspect per-node details below."
                : ""}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 text-sm">
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">S3 Region</div>
                <div className="font-mono font-semibold mt-0.5">{primaryConnParams.region}</div>
              </div>
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">S3 Endpoint</div>
                <div className="font-mono text-xs mt-1 break-all">
                  {primaryConnParams.s3Endpoint || "—"}
                </div>
              </div>
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">S3 Addressing Style</div>
                <div className="font-medium mt-0.5">
                  {primaryConnParams.s3AddressingStyle || "—"}
                </div>
              </div>
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">K2V Endpoint</div>
                <div className="font-mono text-xs mt-1 break-all">
                  {primaryConnParams.k2vEndpoint || "—"}
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
            <CardTitle>Connect Node</CardTitle>
            <CardDescription>Add a new node to the cluster by its address (e.g. 127.0.0.1:3901)</CardDescription>
        </CardHeader>
        <CardContent>
            <form onSubmit={handleConnectNode} className="flex gap-4 items-end">
                <div className="grid gap-2 flex-1">
                    <Label htmlFor="node-addr">Node Address</Label>
                    <Input 
                        id="node-addr" 
                        placeholder="IP:Port" 
                        value={newNodeAddr}
                        onChange={(e) => setNewNodeAddr(e.target.value)}
                    />
                </div>
                <Button type="submit"><Plus className="w-4 h-4 mr-2" /> Connect</Button>
            </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 flex-wrap">
          <CardTitle>Cluster Nodes</CardTitle>
          <div className="flex items-center gap-2">
            <Button
              variant="default"
              onClick={handlePreviewLayout}
              disabled={!hasStaged || isLayoutBusy}
            >
              <Eye className="w-4 h-4 mr-2" />
              {isPreviewBusy ? "Previewing..." : "Preview Changes"}
            </Button>
            {hasStaged && (
              <Button
                variant="outline"
                onClick={handleRevertLayout}
                disabled={isLayoutBusy}
              >
                <RotateCcw className="w-4 h-4 mr-2" />
                {isRevertBusy ? "Reverting..." : "Revert"}
              </Button>
            )}
            <Button
              variant="outline"
              onClick={() => handleApplyLayout()}
              disabled={!hasStaged || isLayoutBusy}
            >
              <Save className="w-4 h-4 mr-2" />
              {isVerifyingApply
                ? "Verifying..."
                : isApplyWriteInFlight
                  ? "Applying..."
                  : "Apply Changes"}
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>ID</TableHead>
                <TableHead>Hostname</TableHead>
                <TableHead>Zone</TableHead>
                <TableHead>Tags</TableHead>
                <TableHead>Partitions</TableHead>
                <TableHead>Capacity</TableHead>
                <TableHead>Data Disk</TableHead>
                <TableHead>Metadata Disk</TableHead>
                <TableHead>Block Manager</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {mergedNodes.map((node) => {
                const nodeStats: NodeStatistics | undefined = nodeStatsRes?.success?.[node.id]
                const nodeStatsErr: string | undefined = nodeStatsRes?.error?.[node.id]
                const bm = nodeStats?.blockManagerStats
                const resyncQueueLen = mergeNodeResyncQueueLen(node.resyncQueueLen, bm?.resyncQueueLen)
                const dataUsage = computePartitionUsage(node.dataPartition)
                const metaUsage = computePartitionUsage(node.metadataPartition)
                return (
                <TableRow key={node.id} className={node._status === 'modified' ? 'bg-yellow-500/10' : node._status === 'added' ? 'bg-green-500/10' : node._status === 'removed' ? 'bg-red-500/10 opacity-50' : ''}>
                  <TableCell className="font-mono text-xs">
                    {node.id.substring(0, 16)}...
                    {node._status !== 'unchanged' && (
                        <Badge variant="outline" className="ml-2 text-[10px] h-5">
                            {node._status}
                        </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <div>{node.hostname}</div>
                    <div className="text-xs text-muted-foreground">{node.addr}</div>
                  </TableCell>
                  <TableCell>{node.zone || "-"}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                        {node.tags?.map((tag, i) => (
                            <span key={tag} className="text-xs">
                                {tag}{i < (node.tags?.length || 0) - 1 ? ", " : ""}
                            </span>
                        )) || "-"}
                    </div>
                  </TableCell>
                  <TableCell>{node.partitions !== undefined ? node.partitions : "-"}</TableCell>
                  <TableCell>{node.capacity ? formatCapacity(node.capacity) : "-"}</TableCell>
                  <TableCell>
                    {dataUsage ? (
                      <div className="text-xs space-y-0.5">
                        <div>{formatCapacity(dataUsage.used)} / {formatCapacity(dataUsage.total)}</div>
                        <div className="text-muted-foreground">{formatCapacity(dataUsage.available)} free</div>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {metaUsage ? (
                      <div className="text-xs space-y-0.5">
                        <div>{formatCapacity(metaUsage.used)} / {formatCapacity(metaUsage.total)}</div>
                        <div className="text-muted-foreground">{formatCapacity(metaUsage.available)} free</div>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {bm || resyncQueueLen !== null ? (
                      <div className="text-xs space-y-0.5">
                        {bm && <div>{bm.rcEntries.toLocaleString()} blocks</div>}
                        {resyncQueueLen !== null && (
                          <div className="flex items-center gap-1 text-muted-foreground">
                            <span
                              className={
                                resyncQueueLen > 0
                                  ? "text-amber-700 dark:text-amber-400 font-medium"
                                  : undefined
                              }
                            >
                              resync: {resyncQueueLen.toLocaleString()}
                            </span>
                            {bm && bm.resyncErrors > 0 && (
                              <Badge variant="destructive" className="text-[10px] h-4 px-1">
                                {bm.resyncErrors} err
                              </Badge>
                            )}
                          </div>
                        )}
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1">
                      {node.isUp !== undefined && (
                          <Badge variant={node.isUp ? "default" : "destructive"}>
                              {node.isUp ? "Up" : "Down"}
                          </Badge>
                      )}
                      {node.draining && (
                          <Badge
                            variant="outline"
                            className="border-amber-500/60 text-amber-700 dark:text-amber-400 text-[10px]"
                          >
                              Draining
                          </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-2">
                        {(nodeStats || nodeStatsErr || node.connectionParameters) && (
                            <Button
                                variant="ghost"
                                size="icon"
                                title="View Node Details & Statistics"
                                onClick={() => setStatsNodeId(node.id)}
                            >
                                <BarChart3 className="h-4 w-4" />
                            </Button>
                        )}
                        <Button
                            variant="ghost"
                            size="icon"
                            disabled={isLayoutBusy}
                            onClick={() => openEditDialog(node)}
                        >
                            <Edit2 className="h-4 w-4" />
                        </Button>
                        {node.hasRole && (
                            <Button
                                variant="ghost"
                                size="icon"
                                disabled={isLayoutBusy}
                                onClick={() => handleDeleteNode(node)}
                                className="text-destructive hover:text-destructive"
                            >
                                <Trash2 className="h-4 w-4" />
                            </Button>
                        )}
                    </div>
                  </TableCell>
                </TableRow>
              )})}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog
        open={!!editingNode}
        onOpenChange={(open) => {
          if (!open && !isUpdatingRole) setEditingNode(null)
        }}
      >
        <DialogContent
          className="sm:max-w-[600px]"
          onEscapeKeyDown={(e) => {
            if (isUpdatingRole) e.preventDefault()
          }}
          onPointerDownOutside={(e) => {
            if (isUpdatingRole) e.preventDefault()
          }}
        >
            <DialogHeader>
                <DialogTitle>Edit Node Role</DialogTitle>
                <DialogDescription className="break-all">
                    Configure zone, capacity and tags for node {editingNode?.id}.
                    <br />
                    <strong>Note:</strong> Changes will be staged. Use &apos;Preview Changes&apos; to review before applying.
                </DialogDescription>
            </DialogHeader>
            <div className="grid gap-4 py-4">
                <div className="grid grid-cols-4 items-center gap-4">
                    <Label htmlFor="zone" className="text-right">Zone</Label>
                    <Input id="zone" value={editZone} onChange={(e) => setEditZone(e.target.value)} className="col-span-3" disabled={isUpdatingRole} />
                </div>
                <div className="grid grid-cols-4 items-center gap-4">
                    <Label htmlFor="capacity" className="text-right">Capacity (GB)</Label>
                    <Input id="capacity" type="number" value={editCapacity} onChange={(e) => setEditCapacity(e.target.value)} className="col-span-3" disabled={isUpdatingRole} />
                </div>
                <div className="grid grid-cols-4 items-center gap-4">
                    <Label htmlFor="tags" className="text-right">Tags</Label>
                    <div className="col-span-3 space-y-1">
                        <Input id="tags" value={editTags} onChange={(e) => setEditTags(e.target.value)} placeholder="ssd, fast, eu-west" disabled={isUpdatingRole} />
                        <p className="text-[10px] text-muted-foreground">Separate multiple tags with commas</p>
                    </div>
                </div>
            </div>
            <DialogFooter>
                <Button variant="outline" disabled={isUpdatingRole} onClick={() => setEditingNode(null)}>Cancel</Button>
                <Button disabled={isLayoutBusy} onClick={handleUpdateNode}>
                    {isUpdatingRole ? "Staging..." : "Save Changes"}
                </Button>
            </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!statsNodeId} onOpenChange={(open) => !open && setStatsNodeId(null)}>
        <DialogContent className="sm:max-w-[760px] max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Node Details & Statistics</DialogTitle>
            <DialogDescription className="font-mono text-xs break-all">
              Node {statsNodeId}
            </DialogDescription>
          </DialogHeader>
          {(() => {
            const selectedStats = statsNodeId ? nodeStatsRes?.success?.[statsNodeId] : undefined
            const selectedErr = statsNodeId ? nodeStatsRes?.error?.[statsNodeId] : undefined
            const selectedNode = statsNodeId ? mergedNodes.find((n) => n.id === statsNodeId) : undefined
            const selectedConn = formatConnectionParameters(selectedNode?.connectionParameters)
            const bm = selectedStats?.blockManagerStats
            const tables = selectedStats?.tableStats
            const effectiveResyncLen = mergeNodeResyncQueueLen(
              selectedNode?.resyncQueueLen,
              bm?.resyncQueueLen
            )
            return (
              <div className="space-y-4 py-2">
                {selectedConn && (
                  <div className="rounded-md border p-3 space-y-2 text-xs">
                    <div className="font-semibold">Connection Parameters</div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <span className="text-muted-foreground">Region: </span>
                        <span className="font-mono">{selectedConn.region}</span>
                      </div>
                      <div>
                        <span className="text-muted-foreground">Addressing: </span>
                        <span>{selectedConn.s3AddressingStyle || "—"}</span>
                      </div>
                      <div className="col-span-2">
                        <span className="text-muted-foreground">S3 Endpoint: </span>
                        <span className="font-mono break-all">{selectedConn.s3Endpoint || "—"}</span>
                      </div>
                      {selectedConn.k2vEndpoint && (
                        <div className="col-span-2">
                          <span className="text-muted-foreground">K2V Endpoint: </span>
                          <span className="font-mono break-all">{selectedConn.k2vEndpoint}</span>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {!selectedStats ? (
                  <div className="text-sm text-muted-foreground">
                    {selectedErr
                      ? `Failed to query node statistics: ${selectedErr}`
                      : "Statistics unavailable for this node."}
                  </div>
                ) : (
                  <>
                    {(bm || effectiveResyncLen !== null) && (
                      <div className="grid grid-cols-3 gap-3">
                        <div className="rounded-md border p-3">
                          <div className="text-xs text-muted-foreground">RC Entries (Blocks)</div>
                          <div className="text-xl font-bold">
                            {bm ? bm.rcEntries.toLocaleString() : "—"}
                          </div>
                        </div>
                        <div className="rounded-md border p-3">
                          <div className="text-xs text-muted-foreground">Resync Queue</div>
                          <div className="text-xl font-bold">
                            {effectiveResyncLen !== null ? effectiveResyncLen.toLocaleString() : "—"}
                          </div>
                        </div>
                        <div className="rounded-md border p-3">
                          <div className="text-xs text-muted-foreground">Resync Errors</div>
                          <div className={`text-xl font-bold ${bm && bm.resyncErrors > 0 ? "text-destructive" : ""}`}>
                            {bm ? bm.resyncErrors.toLocaleString() : "—"}
                          </div>
                        </div>
                      </div>
                    )}

                    {tables && tables.length > 0 ? (
                      <div className="rounded-md border">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>Table</TableHead>
                              <TableHead className="text-right">Items</TableHead>
                              <TableHead className="text-right">Merkle Items</TableHead>
                              <TableHead className="text-right">Merkle Queue</TableHead>
                              <TableHead className="text-right">Insert Queue</TableHead>
                              <TableHead className="text-right">GC Queue</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {tables.map((t) => (
                              <TableRow key={t.tableName}>
                                <TableCell className="font-mono text-xs">{t.tableName}</TableCell>
                                <TableCell className="text-right font-mono text-xs">{t.items.toLocaleString()}</TableCell>
                                <TableCell className="text-right font-mono text-xs">{t.merkleItems.toLocaleString()}</TableCell>
                                <TableCell className="text-right font-mono text-xs">{t.merkleQueueLen.toLocaleString()}</TableCell>
                                <TableCell className="text-right font-mono text-xs">{t.insertQueueLen.toLocaleString()}</TableCell>
                                <TableCell className="text-right font-mono text-xs">{t.gcQueueLen.toLocaleString()}</TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    ) : selectedStats.freeform ? (
                      <pre className="text-xs font-mono bg-muted p-3 rounded overflow-x-auto whitespace-pre-wrap">
                        {selectedStats.freeform}
                      </pre>
                    ) : (
                      <div className="text-sm text-muted-foreground">
                        No table statistics reported for this node.
                      </div>
                    )}
                  </>
                )}
              </div>
            )
          })()}
          <DialogFooter>
            <Button variant="outline" onClick={() => setStatsNodeId(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!previewState}
        onOpenChange={(open) => {
          if (!open) {
            handleClosePreviewDialog()
          }
        }}
      >
        <DialogContent
          className="sm:max-w-[780px] max-h-[85vh] overflow-y-auto"
          onEscapeKeyDown={(e) => {
            if (layoutOpInFlightRef.current === "applying" || isApplyWriteInFlight) e.preventDefault()
          }}
          onPointerDownOutside={(e) => {
            if (layoutOpInFlightRef.current === "applying" || isApplyWriteInFlight) e.preventDefault()
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {previewResult && !isPreviewLayoutError(previewResult)
                ? `Preview Layout Changes (v${previewResult.newLayout.version})`
                : "Preview Layout Changes"}
            </DialogTitle>
            <DialogDescription>
              Review node additions/modifications/removals, usable capacity, and planned partition transfers before applying.
            </DialogDescription>
          </DialogHeader>
          {previewResult && isPreviewLayoutError(previewResult) ? (
            <div className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <div>{previewResult.error}</div>
            </div>
          ) : previewResult ? (
            <ClusterLayoutStatsView
              statistics={previewResult.statistics}
              message={previewResult.message}
              stagedDiff={previewState?.stagedDiff}
              nodeHostnames={nodeHostnames}
              variant="preview"
            />
          ) : null}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={isApplyWriteInFlight}
              onClick={handleClosePreviewDialog}
            >
              Close
            </Button>
            {previewState && previewResult && !isPreviewLayoutError(previewResult) && (
              <Button
                disabled={isLayoutBusy}
                onClick={() =>
                  handleApplyLayout({
                    baselineVersion: previewState.baselineVersion,
                    stagedSnapshot: previewState.stagedSnapshot,
                    stagedDiff: previewState.stagedDiff,
                  })
                }
              >
                <Save className="w-4 h-4 mr-2" />
                {isVerifyingApply
                  ? "Verifying staged layout..."
                  : isApplyWriteInFlight
                    ? "Applying..."
                    : `Apply Layout v${previewResult.newLayout.version}`}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!appliedState} onOpenChange={(open) => !open && setAppliedState(null)}>
        <DialogContent className="sm:max-w-[780px] max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              Layout v{appliedResult?.layout?.version} Applied
            </DialogTitle>
            <DialogDescription>
              New cluster layout committed. Data synchronization and partition rebalancing may still be in progress.
            </DialogDescription>
          </DialogHeader>
          {appliedResult && (
            <ClusterLayoutStatsView
              statistics={appliedResult.statistics}
              message={appliedResult.message}
              stagedDiff={appliedState?.stagedDiff}
              nodeHostnames={nodeHostnames}
              variant="applied"
            />
          )}
          <DialogFooter>
            <Button onClick={() => setAppliedState(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  )
}
