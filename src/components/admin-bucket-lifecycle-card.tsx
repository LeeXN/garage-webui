"use client"

import { useState } from "react"
import { toast } from "sonner"
import { Clock, Plus, Trash2 } from "lucide-react"
import { useUpdateBucket, type BucketInfo, type LifecycleRule } from "@/hooks/use-garage"
import { describeLifecycleFilter, normalizeLifecycleRuleInput } from "@/lib/garage-v23"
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
}

export function AdminBucketLifecycleCard({ bucket }: AdminBucketLifecycleCardProps) {
  const updateBucket = useUpdateBucket()
  const [isAddOpen, setIsAddOpen] = useState(false)

  // Add Rule dialog state
  const [ruleId, setRuleId] = useState("")
  const [enabled, setEnabled] = useState(true)
  const [prefix, setPrefix] = useState("")
  const [sizeGt, setSizeGt] = useState("")
  const [sizeLt, setSizeLt] = useState("")
  const [expirationDays, setExpirationDays] = useState("")
  const [expirationDate, setExpirationDate] = useState("")
  const [abortMpuDays, setAbortMpuDays] = useState("")

  const rules: LifecycleRule[] = Array.isArray(bucket.lifecycleRules) ? bucket.lifecycleRules : []

  const saveRules = async (nextRules: LifecycleRule[], message: string): Promise<boolean> => {
    try {
      const updated = await updateBucket.mutateAsync({
        id: bucket.id,
        lifecycleRules: nextRules,
      })
      if (
        nextRules.length > 0 &&
        (!Array.isArray(updated?.lifecycleRules) || updated.lifecycleRules.length < nextRules.length)
      ) {
        toast.error(
          "Garage did not persist Lifecycle rules via Admin API (requires Garage v2.3.0+)."
        )
        return false
      }
      toast.success(message)
      return true
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Failed to update lifecycle rules"
      toast.error(msg)
      return false
    }
  }

  const handleToggleRule = async (index: number, nextEnabled: boolean) => {
    const nextRules = rules.map((r, i) =>
      i === index ? { ...r, Status: nextEnabled ? "Enabled" : "Disabled" } : r
    )
    await saveRules(nextRules, `Lifecycle rule ${nextEnabled ? "enabled" : "disabled"}`)
  }

  const handleDeleteRule = async (index: number) => {
    const nextRules = rules.filter((_, i) => i !== index)
    await saveRules(nextRules, "Lifecycle rule deleted")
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
      const ok = await saveRules([...rules, rule], "Lifecycle rule added")
      if (!ok) return
      setIsAddOpen(false)
      setRuleId("")
      setEnabled(true)
      setPrefix("")
      setSizeGt("")
      setSizeLt("")
      setExpirationDays("")
      setExpirationDate("")
      setAbortMpuDays("")
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Invalid lifecycle rule"
      toast.error(msg)
    }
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
        <Button size="sm" variant="outline" onClick={() => setIsAddOpen(true)} disabled={updateBucket.isPending}>
          <Plus className="w-3.5 h-3.5 mr-1" /> Add Rule
        </Button>
      </CardHeader>
      <CardContent>
        {rules.length === 0 ? (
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
                  return (
                    <TableRow key={`${rule.ID || "lc"}-${idx}`}>
                      <TableCell className="font-mono text-xs">{rule.ID || `rule-${idx + 1}`}</TableCell>
                      <TableCell className="text-xs">{describeLifecycleFilter(rule.Filter)}</TableCell>
                      <TableCell className="text-xs">
                        {typeof rule.Expiration?.Days === "number"
                          ? `${rule.Expiration.Days} day(s)`
                          : rule.Expiration?.Date
                            ? rule.Expiration.Date.slice(0, 10)
                            : "-"}
                      </TableCell>
                      <TableCell className="text-xs">
                        {typeof rule.AbortIncompleteMultipartUpload?.DaysAfterInitiation === "number"
                          ? `${rule.AbortIncompleteMultipartUpload.DaysAfterInitiation} day(s)`
                          : "-"}
                      </TableCell>
                      <TableCell>
                        <Switch
                          checked={isEnabled}
                          disabled={updateBucket.isPending}
                          onCheckedChange={(checked) => handleToggleRule(idx, checked)}
                        />
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-destructive hover:text-destructive"
                          disabled={updateBucket.isPending}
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
                Configure automatic object expiration or multipart upload cleanup.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-3 py-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="lc-enabled">Rule Enabled</Label>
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
                <Label htmlFor="lc-prefix">Key Prefix Filter (optional, blank = all objects)</Label>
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
              <Button variant="outline" onClick={() => setIsAddOpen(false)}>Cancel</Button>
              <Button onClick={handleAddRule} disabled={updateBucket.isPending}>Add Rule</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  )
}
