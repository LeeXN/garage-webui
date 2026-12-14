"use client"

import { useEffect, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { AlertTriangle, Globe2, Save, ShieldAlert, X } from "lucide-react"
import { useUpdateBucket, type BucketInfo } from "@/hooks/use-garage"
import { garageFetch } from "@/lib/api-client"
import {
  ANONYMOUS_WILDCARD,
  SUPPORTED_ANONYMOUS_OPERATIONS,
  assessAnonymousAccessRisk,
  classifyAnonymousOperation,
  executeVerifiedAnonymousAccessSave,
  normalizeAnonymousOperations,
  partitionAnonymousOperations,
} from "@/lib/garage-v30"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"

interface AdminBucketAnonymousAccessCardProps {
  bucket: BucketInfo
  supported?: boolean
}

export function AdminBucketAnonymousAccessCard({
  bucket,
  supported = true,
}: AdminBucketAnonymousAccessCardProps) {
  const queryClient = useQueryClient()
  const updateBucket = useUpdateBucket()

  const serverOps = Array.isArray(bucket.anonymousAccess?.allowedOperations)
    ? bucket.anonymousAccess.allowedOperations
    : []

  const normalizedServer = [...new Set(serverOps)].sort()
  const serverOpsKey = JSON.stringify(normalizedServer)

  const [selectedOps, setSelectedOps] = useState<string[]>(normalizedServer)
  const [pendingConfirm, setPendingConfirm] = useState<{
    bucketId: string
    baselineOps: string[]
    nextOps: string[]
  } | null>(null)
  const [riskAckChecked, setRiskAckChecked] = useState(false)
  const [isVerifying, setIsVerifying] = useState(false)
  const [isWriting, setIsWriting] = useState(false)
  const verifyAbortRef = useRef<AbortController | null>(null)
  const writingRef = useRef(false)

  useEffect(() => {
    setSelectedOps(JSON.parse(serverOpsKey) as string[])
  }, [bucket.id, serverOpsKey])

  useEffect(() => {
    return () => {
      verifyAbortRef.current?.abort()
    }
  }, [])

  const isBusy = isVerifying || isWriting || updateBucket.isPending
  const isWriteInFlight = isWriting || updateBucket.isPending

  const normalizedSelected = [...new Set(selectedOps)].sort()
  const isDirty = serverOpsKey !== JSON.stringify(normalizedSelected)
  const { active: serverActive, inactive: serverInactive } = partitionAnonymousOperations(normalizedServer)
  const { inactive: selectedInactive } = partitionAnonymousOperations(normalizedSelected)
  const selectedRisk = assessAnonymousAccessRisk(normalizedSelected)

  const toggleOperation = (op: string) => {
    setSelectedOps((prev) =>
      prev.includes(op) ? prev.filter((item) => item !== op) : [...prev, op]
    )
  }

  const removeInactiveOp = (op: string) => {
    setSelectedOps((prev) => prev.filter((item) => item !== op))
  }

  const removeAllInactiveOps = () => {
    const inactiveSet = new Set(selectedInactive)
    setSelectedOps((prev) => prev.filter((item) => !inactiveSet.has(item)))
  }

  const executeSave = async (
    bucketId: string,
    baselineOps: string[],
    nextOps: string[]
  ): Promise<"ok" | "cancelled" | "failed"> => {
    if (verifyAbortRef.current || writingRef.current) return "failed"
    const controller = new AbortController()
    verifyAbortRef.current = controller
    setIsVerifying(true)

    try {
      const outcome = await executeVerifiedAnonymousAccessSave({
        expectedBucketId: bucketId,
        baselineOperations: baselineOps,
        nextOperations: nextOps,
        signal: controller.signal,
        fetchLatestBucket: (signal) =>
          garageFetch<BucketInfo>(`/v2/GetBucketInfo?id=${encodeURIComponent(bucketId)}`, {
            signal,
          }),
        updateBucketAnonymousAccess: async (id, anonymousAccess) => {
          writingRef.current = true
          setIsWriting(true)
          setIsVerifying(false)
          return updateBucket.mutateAsync({ id, anonymousAccess })
        },
      })

      if (outcome.status === "cancelled") {
        return "cancelled"
      }
      if (outcome.status === "stale") {
        if (outcome.latestBucket) {
          queryClient.setQueriesData<BucketInfo>(
            { queryKey: ["bucket"] },
            (prev) => (prev && prev.id === outcome.latestBucket?.id ? outcome.latestBucket : prev)
          )
        }
        await queryClient.invalidateQueries({ queryKey: ["bucket"] })
        toast.error(outcome.reason)
        return "failed"
      }
      if (outcome.status === "not_applied") {
        toast.error(outcome.reason)
        return "failed"
      }

      toast.success(
        nextOps.length === 0
          ? "Anonymous access disabled"
          : `Anonymous access updated (${nextOps.length} operation(s))`
      )
      return "ok"
    } catch (error: unknown) {
      if (controller.signal.aborted) return "cancelled"
      const msg = error instanceof Error ? error.message : "Failed to update anonymous access"
      toast.error(msg)
      return "failed"
    } finally {
      if (verifyAbortRef.current === controller) {
        verifyAbortRef.current = null
      }
      writingRef.current = false
      setIsWriting(false)
      setIsVerifying(false)
    }
  }

  const handleSaveClick = async () => {
    let validated: string[]
    try {
      validated = normalizeAnonymousOperations(selectedOps, normalizedServer)
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : "Invalid operation")
      return
    }

    // Disabling anonymous access completely or removing only inactive operations needs no public-exposure modal
    const nextPartition = partitionAnonymousOperations(validated)
    if (validated.length === 0 || nextPartition.active.length === 0) {
      await executeSave(bucket.id, normalizedServer, validated)
      return
    }

    // Enabling or modifying active anonymous read access opens an explicit confirmation dialog
    setRiskAckChecked(false)
    setPendingConfirm({
      bucketId: bucket.id,
      baselineOps: normalizedServer,
      nextOps: validated,
    })
  }

  const handleCloseConfirm = () => {
    if (writingRef.current || isWriteInFlight) return
    if (verifyAbortRef.current) {
      verifyAbortRef.current.abort()
      verifyAbortRef.current = null
    }
    setPendingConfirm(null)
    setRiskAckChecked(false)
  }

  const handleConfirmSave = async () => {
    if (!pendingConfirm || isBusy) return
    const result = await executeSave(
      pendingConfirm.bucketId,
      pendingConfirm.baselineOps,
      pendingConfirm.nextOps
    )
    // Close confirmation dialog on success OR stale/error so operator must re-review latest config
    if (result !== "cancelled") {
      setPendingConfirm(null)
      setRiskAckChecked(false)
    }
  }

  if (!supported) {
    return (
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <CardTitle className="flex items-center gap-2">
              <Globe2 className="w-4 h-4" /> Anonymous HTTP Access
            </CardTitle>
            <Badge variant="secondary" className="text-[10px] font-normal">
              v3.0+
            </Badge>
          </div>
          <CardDescription>
            Bucket-level anonymous S3 read operations require Garage v3.0.0 or newer.
          </CardDescription>
        </CardHeader>
      </Card>
    )
  }

  const pendingRisk = pendingConfirm ? assessAnonymousAccessRisk(pendingConfirm.nextOps) : null
  const bucketDisplay = bucket.globalAliases?.[0] || bucket.id

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <CardTitle className="flex items-center gap-2">
              <Globe2 className="w-4 h-4" /> Anonymous HTTP Access
            </CardTitle>
            <Badge variant="secondary" className="text-[10px] font-normal">
              v3.0+
            </Badge>
          </div>
          <Badge
            variant={
              serverActive.length === 0
                ? "outline"
                : serverActive.includes(ANONYMOUS_WILDCARD)
                  ? "destructive"
                  : "secondary"
            }
          >
            {serverActive.length === 0
              ? serverInactive.length > 0
                ? `${serverInactive.length} inactive op(s)`
                : "Disabled"
              : serverActive.includes(ANONYMOUS_WILDCARD)
                ? "All read ops (*)"
                : `${serverActive.length} read op(s) public`}
          </Badge>
        </div>
        <CardDescription>
          Allow selected read-only S3 operations on this bucket without authentication credentials.
          Garage v3.0.0-beta1 enforces read-only anonymous execution (write and owner requests always
          require credentials).
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {selectedRisk.level !== "none" && (
          <div
            className={`rounded-md border p-3 text-xs flex items-start gap-2 ${
              selectedRisk.level === "wildcard"
                ? "border-destructive/50 bg-destructive/10 text-destructive"
                : "border-amber-500/50 bg-amber-500/10 text-amber-900 dark:text-amber-200"
            }`}
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>{selectedRisk.summary}</div>
          </div>
        )}

        <div className="space-y-2">
          <Label className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Supported Anonymous Read Operations (Garage v3.0.0-beta1)
          </Label>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {SUPPORTED_ANONYMOUS_OPERATIONS.map((op) => (
              <label
                key={op}
                className="flex items-center gap-2 rounded border px-2.5 py-1.5 text-xs cursor-pointer hover:bg-muted/50"
              >
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 accent-primary"
                  checked={selectedOps.includes(op)}
                  disabled={isBusy}
                  onChange={() => toggleOperation(op)}
                />
                <span className="font-mono">{op}</span>
              </label>
            ))}
          </div>
        </div>

        <div className="space-y-2 border-t pt-3">
          <Label className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Wildcard
          </Label>
          <label className="flex items-start gap-2 rounded border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs cursor-pointer hover:bg-amber-500/10">
            <input
              type="checkbox"
              className="mt-0.5 h-3.5 w-3.5 accent-destructive"
              checked={selectedOps.includes(ANONYMOUS_WILDCARD)}
              disabled={isBusy}
              onChange={() => toggleOperation(ANONYMOUS_WILDCARD)}
            />
            <div className="space-y-0.5">
              <div className="font-mono font-semibold">* (All supported anonymous read operations)</div>
              <div className="text-muted-foreground">
                Matches all anonymous read endpoints supported by Garage (currently the 6 operations
                above). Does not grant anonymous write or owner access, though future Garage versions
                may add more anonymous read endpoints.
              </div>
            </div>
          </label>
        </div>

        {selectedInactive.length > 0 && (
          <div className="space-y-2 rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-xs">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-semibold text-amber-900 dark:text-amber-200">
                Inactive operations configured on server ({selectedInactive.length})
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-[11px]"
                disabled={isBusy}
                onClick={removeAllInactiveOps}
              >
                Remove All Inactive
              </Button>
            </div>
            <p className="text-muted-foreground">
              These operations exist in the bucket&apos;s stored anonymous list (e.g. set via CLI),
              but Garage v3.0.0-beta1 rejects unauthenticated calls to them. They are preserved
              until you remove them and click Save.
            </p>
            <div className="flex flex-wrap gap-1.5">
              {selectedInactive.map((op) => (
                <Badge
                  key={op}
                  variant="outline"
                  className="font-mono text-[10px] flex items-center gap-1"
                >
                  <span>{op}</span>
                  <button
                    type="button"
                    onClick={() => removeInactiveOp(op)}
                    disabled={isBusy}
                    className="hover:text-destructive disabled:opacity-50"
                    title={`Remove inactive operation ${op}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </Badge>
              ))}
            </div>
          </div>
        )}

        <div className="flex items-center justify-between pt-2 border-t gap-2 flex-wrap">
          <div className="flex flex-wrap gap-1">
            {normalizedSelected.length === 0 ? (
              <span className="text-xs text-muted-foreground">No anonymous operations selected.</span>
            ) : (
              normalizedSelected.map((op) => {
                const cat = classifyAnonymousOperation(op)
                return (
                  <Badge
                    key={op}
                    variant={
                      cat === "wildcard"
                        ? "destructive"
                        : cat === "read"
                          ? "secondary"
                          : "outline"
                    }
                    className="font-mono text-[10px]"
                  >
                    {op}
                    {cat === "inactive" || cat === "unknown" ? " (inactive)" : ""}
                  </Badge>
                )
              })
            )}
          </div>
          <div className="flex items-center gap-2">
            {normalizedSelected.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isBusy}
                onClick={() => setSelectedOps([])}
              >
                Clear All
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              disabled={!isDirty || isBusy}
              onClick={handleSaveClick}
            >
              <Save className="w-3.5 h-3.5 mr-1.5" />
              {isBusy ? "Saving..." : "Save Anonymous Access"}
            </Button>
          </div>
        </div>

        <Dialog
          open={!!pendingConfirm}
          onOpenChange={(open) => {
            if (!open) handleCloseConfirm()
          }}
        >
          <DialogContent
            className="sm:max-w-[500px]"
            onEscapeKeyDown={(e) => {
              if (writingRef.current || isWriteInFlight) e.preventDefault()
            }}
            onPointerDownOutside={(e) => {
              if (writingRef.current || isWriteInFlight) e.preventDefault()
            }}
          >
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-amber-700 dark:text-amber-300">
                <ShieldAlert className="w-5 h-5" /> Confirm Public Anonymous Read Access
              </DialogTitle>
              <DialogDescription>
                Review the unauthenticated S3 read operations being granted on bucket{" "}
                <strong className="font-mono">{bucketDisplay}</strong>.
              </DialogDescription>
            </DialogHeader>
            {pendingConfirm && pendingRisk && (
              <div className="space-y-3 text-xs">
                <div className="rounded-md border p-3 bg-muted/40 space-y-2">
                  <div className="font-medium text-foreground">
                    Operations saved to bucket anonymous policy ({pendingConfirm.nextOps.length}):
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {pendingConfirm.nextOps.map((op) => {
                      const cat = classifyAnonymousOperation(op)
                      return (
                        <Badge
                          key={op}
                          variant={
                            cat === "wildcard"
                              ? "destructive"
                              : cat === "read"
                                ? "secondary"
                                : "outline"
                          }
                          className="font-mono text-[10px]"
                        >
                          {op}
                          {cat === "inactive" || cat === "unknown" ? " (inactive)" : ""}
                        </Badge>
                      )
                    })}
                  </div>
                </div>
                <div
                  className={`rounded-md border p-3 ${
                    pendingRisk.hasWildcard
                      ? "border-destructive/40 bg-destructive/10 text-destructive"
                      : "border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200"
                  }`}
                >
                  {pendingRisk.summary}
                </div>
                {pendingRisk.requiresExplicitCheckbox && (
                  <label className="flex items-start gap-2 cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 accent-destructive"
                      checked={riskAckChecked}
                      disabled={isBusy}
                      onChange={(e) => setRiskAckChecked(e.target.checked)}
                    />
                    <span className="text-foreground">
                      I understand that wildcard (<code>*</code>) exposes all supported anonymous
                      read operations on this bucket without S3 credentials, including any read
                      endpoints added in future Garage versions.
                    </span>
                  </label>
                )}
              </div>
            )}
            <DialogFooter>
              <Button
                variant="outline"
                disabled={isWriteInFlight}
                onClick={handleCloseConfirm}
              >
                Cancel
              </Button>
              <Button
                variant={pendingRisk?.hasWildcard ? "destructive" : "default"}
                disabled={
                  isBusy ||
                  Boolean(pendingRisk?.requiresExplicitCheckbox && !riskAckChecked)
                }
                onClick={handleConfirmSave}
              >
                {isVerifying
                  ? "Verifying..."
                  : isWriteInFlight
                    ? "Applying..."
                    : "Confirm & Apply"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  )
}
