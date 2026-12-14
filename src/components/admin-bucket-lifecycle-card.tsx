"use client"

import { useEffect, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { AlertTriangle, Clock, Plus, Trash2 } from "lucide-react"
import { garageFetch } from "@/lib/api-client"
import { useUpdateBucket, type BucketInfo, type LifecycleRule } from "@/hooks/use-garage"
import {
  describeLifecycleFilter,
  executeVerifiedLifecycleSave,
  isAllObjectsLifecycleFilter,
  isEnabledExpirationLifecycleRule,
  normalizeLifecycleRuleInput,
} from "@/lib/garage-v23"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Badge } from "@/components/ui/badge"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

interface AdminBucketLifecycleCardProps {
  bucket: BucketInfo
  supported?: boolean
}

interface PendingExpirationConfirm {
  bucketId: string
  baselineRules: LifecycleRule[]
  rule: LifecycleRule
  nextRules: LifecycleRule[]
  successMessage: string
  closeAddDialogOnSuccess: boolean
}

export function AdminBucketLifecycleCard({
  bucket,
  supported = true,
}: AdminBucketLifecycleCardProps) {
  const queryClient = useQueryClient()
  const updateBucket = useUpdateBucket()
  const [isAddOpen, setIsAddOpen] = useState(false)
  const [isVerifying, setIsVerifying] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const verifyAbortRef = useRef<AbortController | null>(null)
  const submittingRef = useRef(false)

  useEffect(() => {
    return () => {
      verifyAbortRef.current?.abort()
    }
  }, [])

  // Add Rule dialog state — default to DISABLED to prevent accidental whole-bucket deletion
  const [ruleId, setRuleId] = useState("")
  const [enabled, setEnabled] = useState(false)
  const [prefix, setPrefix] = useState("")
  const [sizeGt, setSizeGt] = useState("")
  const [sizeLt, setSizeLt] = useState("")
  const [expirationDays, setExpirationDays] = useState("")
  const [expirationDate, setExpirationDate] = useState("")
  const [abortMpuDays, setAbortMpuDays] = useState("")

  // Dangerous expiration confirmation dialog state (P1-1)
  const [pendingConfirm, setPendingConfirm] = useState<PendingExpirationConfirm | null>(null)
  const [confirmChecked, setConfirmChecked] = useState(false)

  const rules: LifecycleRule[] = Array.isArray(bucket.lifecycleRules) ? bucket.lifecycleRules : []
  const bucketLabel = bucket.globalAliases?.[0] || bucket.id

  const resetAddForm = () => {
    setRuleId("")
    setEnabled(false)
    setPrefix("")
    setSizeGt("")
    setSizeLt("")
    setExpirationDays("")
    setExpirationDate("")
    setAbortMpuDays("")
  }

  const isWriteInFlight = isSubmitting || updateBucket.isPending
  const isBusy = isVerifying || isWriteInFlight

  const abortActiveVerification = () => {
    if (verifyAbortRef.current) {
      verifyAbortRef.current.abort()
      verifyAbortRef.current = null
    }
  }

  const saveRules = async (
    targetBucketId: string,
    baselineRules: LifecycleRule[],
    nextRules: LifecycleRule[],
    message: string
  ): Promise<boolean> => {
    abortActiveVerification()
    const controller = new AbortController()
    verifyAbortRef.current = controller
    setIsVerifying(true)
    try {
      const outcome = await executeVerifiedLifecycleSave({
        bucketId: targetBucketId,
        baselineRules,
        nextRules,
        signal: controller.signal,
        fetchLatestBucket: (id, signal) =>
          garageFetch<BucketInfo>(`/v2/GetBucketInfo?id=${encodeURIComponent(id)}`, { signal }),
        updateBucketLifecycle: async (id, rulesToSave) => {
          submittingRef.current = true
          setIsSubmitting(true)
          setIsVerifying(false)
          return updateBucket.mutateAsync({
            id,
            lifecycleRules: rulesToSave,
          })
        },
      })

      if (outcome.status === "cancelled") {
        return false
      }
      if (outcome.status === "stale") {
        if (outcome.latestBucket && outcome.latestBucket.id === targetBucketId) {
          queryClient.setQueriesData<BucketInfo>(
            { queryKey: ["bucket"] },
            (prev) => (prev && prev.id === outcome.latestBucket!.id ? outcome.latestBucket! : prev)
          )
        }
        await queryClient.invalidateQueries({ queryKey: ["bucket"] })
        toast.error(outcome.reason)
        return false
      }
      if (outcome.status === "unapplied") {
        toast.error(outcome.reason)
        return false
      }

      toast.success(message)
      return true
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        return false
      }
      const msg = error instanceof Error ? error.message : "Failed to update lifecycle rules"
      toast.error(msg)
      return false
    } finally {
      if (verifyAbortRef.current === controller) {
        verifyAbortRef.current = null
      }
      submittingRef.current = false
      setIsSubmitting(false)
      setIsVerifying(false)
    }
  }

  const handleToggleRule = async (index: number, nextEnabled: boolean) => {
    const targetRule = rules[index]
    if (!targetRule) return
    const updatedRule: LifecycleRule = {
      ...targetRule,
      Status: nextEnabled ? "Enabled" : "Disabled",
    }
    const nextRules = rules.map((r, i) => (i === index ? updatedRule : r))

    if (nextEnabled && isEnabledExpirationLifecycleRule(updatedRule)) {
      setConfirmChecked(false)
      setPendingConfirm({
        bucketId: bucket.id,
        baselineRules: rules,
        rule: updatedRule,
        nextRules,
        successMessage: "Lifecycle rule enabled",
        closeAddDialogOnSuccess: false,
      })
      return
    }

    await saveRules(bucket.id, rules, nextRules, `Lifecycle rule ${nextEnabled ? "enabled" : "disabled"}`)
  }

  const handleDeleteRule = async (index: number) => {
    const nextRules = rules.filter((_, i) => i !== index)
    await saveRules(bucket.id, rules, nextRules, "Lifecycle rule deleted")
  }

  const handleAddRule = async () => {
    try {
      const rule = normalizeLifecycleRuleInput({
        id: ruleId,
        enabled,
        prefix,
        objectSizeGreaterThan: sizeGt.trim() === "" ? null : Number(sizeGt),
        objectSizeLessThan: sizeLt.trim() === "" ? null : Number(sizeLt),
        expirationDays: expirationDays.trim() === "" ? null : Number(expirationDays),
        expirationDate,
        abortIncompleteMpuDays: abortMpuDays.trim() === "" ? null : Number(abortMpuDays),
      })
      const nextRules = [...rules, rule]

      if (isEnabledExpirationLifecycleRule(rule)) {
        setConfirmChecked(false)
        setPendingConfirm({
          bucketId: bucket.id,
          baselineRules: rules,
          rule,
          nextRules,
          successMessage: "Lifecycle rule added and enabled",
          closeAddDialogOnSuccess: true,
        })
        return
      }

      const ok = await saveRules(bucket.id, rules, nextRules, "Lifecycle rule added (disabled)")
      if (!ok) return
      setIsAddOpen(false)
      resetAddForm()
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Invalid lifecycle rule"
      toast.error(msg)
    }
  }

  const handleCloseConfirmDialog = () => {
    // Never allow closing once UpdateBucket is in flight; abort cleanly if still in pre-write verification
    if (submittingRef.current || isWriteInFlight) return
    abortActiveVerification()
    setPendingConfirm(null)
    setConfirmChecked(false)
  }

  const handleConfirmDangerousEnable = async () => {
    if (!pendingConfirm || !confirmChecked || isBusy) return
    const { bucketId, baselineRules, nextRules, successMessage, closeAddDialogOnSuccess } =
      pendingConfirm

    const ok = await saveRules(bucketId, baselineRules, nextRules, successMessage)
    if (!ok) {
      // If stale or cancelled, close the stale confirmation dialog cleanly
      setPendingConfirm(null)
      setConfirmChecked(false)
      return
    }
    setPendingConfirm(null)
    setConfirmChecked(false)
    if (closeAddDialogOnSuccess) {
      setIsAddOpen(false)
      resetAddForm()
    }
  }

  const formatExpiration = (rule: LifecycleRule): string => {
    if (typeof rule.Expiration?.Days === "number") {
      return `${rule.Expiration.Days} day(s)`
    }
    if (rule.Expiration?.Date) {
      return `${rule.Expiration.Date.slice(0, 10)} (UTC)`
    }
    return "-"
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-2">
        <div>
          <CardTitle className="flex items-center gap-2">
            <Clock className="w-4 h-4" /> Lifecycle Rules
            <Badge variant="secondary" className="text-[10px] font-normal">Admin API v2.3+</Badge>
          </CardTitle>
          <CardDescription>
            Automatically expire old objects or abort incomplete multipart uploads.
          </CardDescription>
        </div>
        {supported && (
          <Button size="sm" variant="outline" onClick={() => setIsAddOpen(true)} disabled={isBusy}>
            <Plus className="w-3.5 h-3.5 mr-1" /> Add Rule
          </Button>
        )}
      </CardHeader>
      <CardContent>
        {!supported ? (
          <div className="text-sm text-muted-foreground py-4 px-3 border rounded-md bg-muted/30">
            Admin API Lifecycle Rules management requires <strong>Garage v2.3.0 or newer</strong>. Upgrade your Garage cluster to manage lifecycle policies from the Admin UI.
          </div>
        ) : rules.length === 0 ? (
          <div className="text-sm text-muted-foreground py-4 text-center border rounded-md bg-muted/30">
            No lifecycle rules configured for this bucket.
          </div>
        ) : (
          <div className="rounded-md border overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>ID</TableHead>
                  <TableHead>Filter</TableHead>
                  <TableHead>Expiration</TableHead>
                  <TableHead>Abort Multipart</TableHead>
                  <TableHead>Enabled</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rules.map((rule, idx) => {
                  const isEnabled = rule.Status === "Enabled"
                  const isWholeBucket = isAllObjectsLifecycleFilter(rule.Filter)
                  return (
                    <TableRow key={`${rule.ID || "lc"}-${idx}`}>
                      <TableCell className="font-mono text-xs">{rule.ID || `rule-${idx + 1}`}</TableCell>
                      <TableCell className="text-xs">
                        {isWholeBucket ? (
                          <Badge variant="outline" className="text-[10px] border-amber-500/60 text-amber-700 dark:text-amber-400">
                            All objects
                          </Badge>
                        ) : (
                          describeLifecycleFilter(rule.Filter)
                        )}
                      </TableCell>
                      <TableCell className="text-xs">{formatExpiration(rule)}</TableCell>
                      <TableCell className="text-xs">
                        {typeof rule.AbortIncompleteMultipartUpload?.DaysAfterInitiation === "number"
                          ? `${rule.AbortIncompleteMultipartUpload.DaysAfterInitiation} day(s)`
                          : "-"}
                      </TableCell>
                      <TableCell>
                        <Switch
                          checked={isEnabled}
                          disabled={isBusy}
                          onCheckedChange={(checked) => handleToggleRule(idx, checked)}
                        />
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-destructive hover:text-destructive"
                          disabled={isBusy}
                          onClick={() => handleDeleteRule(idx)}
                          title="Delete lifecycle rule"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        )}

        <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
          <DialogContent className="sm:max-w-[520px]">
            <DialogHeader>
              <DialogTitle>Add Lifecycle Rule</DialogTitle>
              <DialogDescription>
                New rules start disabled by default. Enabling an object expiration rule will permanently delete matching existing and future objects.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-3 py-2">
              <div className="flex items-center justify-between">
                <div>
                  <Label htmlFor="lc-enabled">Enable Immediately</Label>
                  <p className="text-[11px] text-muted-foreground">
                    Recommended: keep disabled first to review the filter scope.
                  </p>
                </div>
                <Switch id="lc-enabled" checked={enabled} onCheckedChange={setEnabled} />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="lc-id">Rule ID (optional)</Label>
                <Input
                  id="lc-id"
                  value={ruleId}
                  onChange={(e) => setRuleId(e.target.value)}
                  placeholder="e.g. expire-temp-backups"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="lc-prefix">Key Prefix Filter (optional — blank applies to ALL objects)</Label>
                <Input
                  id="lc-prefix"
                  value={prefix}
                  onChange={(e) => setPrefix(e.target.value)}
                  placeholder="e.g. tmp/"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="lc-gt">Size &gt; Bytes (optional)</Label>
                  <Input
                    id="lc-gt"
                    type="number"
                    min={0}
                    value={sizeGt}
                    onChange={(e) => setSizeGt(e.target.value)}
                    placeholder="e.g. 1024"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="lc-lt">Size &lt; Bytes (optional)</Label>
                  <Input
                    id="lc-lt"
                    type="number"
                    min={1}
                    value={sizeLt}
                    onChange={(e) => setSizeLt(e.target.value)}
                    placeholder="e.g. 104857600"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="lc-exp-days">Expire After Days</Label>
                  <Input
                    id="lc-exp-days"
                    type="number"
                    min={1}
                    value={expirationDays}
                    onChange={(e) => setExpirationDays(e.target.value)}
                    placeholder="e.g. 30"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="lc-exp-date">Or Expire On Date (UTC)</Label>
                  <Input
                    id="lc-exp-date"
                    type="date"
                    value={expirationDate}
                    onChange={(e) => setExpirationDate(e.target.value)}
                  />
                </div>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="lc-abort-mpu">Abort Incomplete Multipart Uploads After Days</Label>
                <Input
                  id="lc-abort-mpu"
                  type="number"
                  min={1}
                  value={abortMpuDays}
                  onChange={(e) => setAbortMpuDays(e.target.value)}
                  placeholder="e.g. 7"
                />
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsAddOpen(false)} disabled={isBusy}>Cancel</Button>
              <Button onClick={handleAddRule} disabled={isBusy}>
                {isBusy ? "Saving..." : enabled ? "Review & Add Rule" : "Add Disabled Rule"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog
          open={!!pendingConfirm}
          onOpenChange={(open) => {
            if (!open) {
              handleCloseConfirmDialog()
            }
          }}
        >
          <DialogContent
            className="sm:max-w-[480px]"
            onEscapeKeyDown={(e) => {
              if (submittingRef.current || isWriteInFlight) e.preventDefault()
            }}
            onPointerDownOutside={(e) => {
              if (submittingRef.current || isWriteInFlight) e.preventDefault()
            }}
          >
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-destructive">
                <AlertTriangle className="w-5 h-5" /> Enable Object Expiration
              </DialogTitle>
              <DialogDescription>
                This rule will automatically delete existing and future objects that match the expiration condition.
              </DialogDescription>
            </DialogHeader>
            {pendingConfirm && (
              <div className="space-y-4 py-2 text-sm">
                <div className="rounded-md border p-3 bg-muted/40 space-y-2">
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">Bucket</span>
                    <span className="font-mono font-medium truncate">{bucketLabel}</span>
                  </div>
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">Scope</span>
                    <span
                      className={
                        isAllObjectsLifecycleFilter(pendingConfirm.rule.Filter)
                          ? "font-semibold text-destructive"
                          : "font-mono"
                      }
                    >
                      {describeLifecycleFilter(pendingConfirm.rule.Filter)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">Expiration</span>
                    <span className="font-medium">{formatExpiration(pendingConfirm.rule)}</span>
                  </div>
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">Recovery</span>
                    <span className="text-destructive font-medium">Permanent (no object versioning)</span>
                  </div>
                </div>

                {isAllObjectsLifecycleFilter(pendingConfirm.rule.Filter) && (
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
                    Warning: No prefix or size filter is set. Every object in bucket <strong>{bucketLabel}</strong> that meets the expiration condition will be deleted.
                  </div>
                )}

                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 accent-destructive"
                    checked={confirmChecked}
                    onChange={(e) => setConfirmChecked(e.target.checked)}
                  />
                  <span className="text-xs leading-relaxed">
                    I understand that matching existing and future objects may be permanently deleted and cannot be recovered.
                  </span>
                </label>
              </div>
            )}
            <DialogFooter>
              <Button
                variant="outline"
                disabled={isWriteInFlight}
                onClick={handleCloseConfirmDialog}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={!confirmChecked || isBusy}
                onClick={handleConfirmDangerousEnable}
              >
                {isVerifying
                  ? "Verifying latest rules..."
                  : isWriteInFlight
                    ? "Enabling..."
                    : "Enable Lifecycle Rule"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  )
}
