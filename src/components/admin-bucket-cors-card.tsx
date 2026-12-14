"use client"

import { useState } from "react"
import { toast } from "sonner"
import { Check, Plus, ShieldCheck, Trash2, X } from "lucide-react"
import { useUpdateBucket, type BucketInfo, type CorsRule } from "@/hooks/use-garage"
import {
  buildWebUploadCorsRule,
  corsRulesEqual,
  normalizeCorsRuleInput,
  VALID_CORS_METHODS,
} from "@/lib/garage-v23"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

interface AdminBucketCorsCardProps {
  bucket: BucketInfo
}

export function AdminBucketCorsCard({ bucket }: AdminBucketCorsCardProps) {
  const updateBucket = useUpdateBucket()
  // Default to current WebUI origin only; wildcard "*" requires explicit opt-in
  const [allowAllOrigins, setAllowAllOrigins] = useState(false)
  const [isAddOpen, setIsAddOpen] = useState(false)

  // Custom rule dialog state
  const [ruleId, setRuleId] = useState("")
  const [originsText, setOriginsText] = useState("")
  const [selectedMethods, setSelectedMethods] = useState<string[]>([...VALID_CORS_METHODS])
  const [headersText, setHeadersText] = useState("*")
  const [exposeHeadersText, setExposeHeadersText] = useState("ETag")
  const [maxAgeText, setMaxAgeText] = useState("3000")

  const rules: CorsRule[] = Array.isArray(bucket.corsRules) ? bucket.corsRules : []

  const saveRules = async (nextRules: CorsRule[], successMessage: string): Promise<boolean> => {
    try {
      const updated = await updateBucket.mutateAsync({
        id: bucket.id,
        corsRules: nextRules,
      })
      if (!corsRulesEqual(updated?.corsRules, nextRules)) {
        toast.error(
          "Garage did not apply the requested CORS changes via Admin API (verify Garage v2.3.0+ support and refresh)."
        )
        return false
      }
      toast.success(successMessage)
      return true
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Failed to update CORS rules"
      toast.error(msg)
      return false
    }
  }

  const handleApplyQuickPolicy = async () => {
    const origin = typeof window !== "undefined" ? window.location.origin : "*"
    const origins = allowAllOrigins ? ["*"] : [origin]
    const quickRule = buildWebUploadCorsRule(origins)
    const remaining = rules.filter((r) => r.ID !== quickRule.ID)
    await saveRules([...remaining, quickRule], "CORS policy applied via Admin API")
  }

  const handleDeleteRule = async (index: number) => {
    const nextRules = rules.filter((_, i) => i !== index)
    await saveRules(nextRules, "CORS rule removed")
  }

  const handleClearAll = async () => {
    if (!confirm("Remove all CORS rules from this bucket?")) return
    await saveRules([], "All CORS rules cleared")
  }

  const toggleMethod = (method: string) => {
    setSelectedMethods((prev) =>
      prev.includes(method) ? prev.filter((m) => m !== method) : [...prev, method]
    )
  }

  const handleAddCustomRule = async () => {
    try {
      const rule = normalizeCorsRuleInput({
        id: ruleId,
        allowedOrigins: originsText.split(/[,\n]/),
        allowedMethods: selectedMethods,
        allowedHeaders: headersText.split(/[,\n]/),
        exposeHeaders: exposeHeadersText.split(/[,\n]/),
        maxAgeSeconds: maxAgeText.trim() === "" ? null : Number(maxAgeText),
      })
      const ok = await saveRules([...rules, rule], "CORS rule added")
      if (!ok) return
      setIsAddOpen(false)
      setRuleId("")
      setOriginsText("")
      setSelectedMethods([...VALID_CORS_METHODS])
      setHeadersText("*")
      setExposeHeadersText("ETag")
      setMaxAgeText("3000")
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Invalid CORS rule"
      toast.error(msg)
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-2">
        <div>
          <CardTitle className="flex items-center gap-2">
            CORS Configuration
            <Badge variant="secondary" className="text-[10px] font-normal">
              <ShieldCheck className="w-3 h-3 mr-1" /> Admin API v2.3+
            </Badge>
          </CardTitle>
          <CardDescription>
            Manage Cross-Origin Resource Sharing directly via Garage Admin API (no S3 Owner key required).
          </CardDescription>
        </div>
        <Button size="sm" variant="outline" onClick={() => setIsAddOpen(true)} disabled={updateBucket.isPending}>
          <Plus className="w-3.5 h-3.5 mr-1" /> Add Rule
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="rounded-md border p-3 bg-muted/40 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-medium">Current Rules ({rules.length})</h4>
            {rules.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs text-destructive hover:text-destructive"
                onClick={handleClearAll}
                disabled={updateBucket.isPending}
              >
                Clear All
              </Button>
            )}
          </div>

          {rules.length > 0 ? (
            <div className="space-y-2">
              <div className="flex items-center text-xs text-green-600">
                <Check className="w-3.5 h-3.5 mr-1.5" /> CORS is configured
              </div>
              {rules.map((rule, idx) => (
                <div
                  key={`${rule.ID || "rule"}-${idx}`}
                  className="rounded border bg-background p-2.5 text-xs flex items-start justify-between gap-2"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      {rule.ID && <Badge variant="outline" className="font-mono text-[10px]">{rule.ID}</Badge>}
                      <span className="font-medium">Origins:</span>
                      <code className="bg-muted px-1 rounded break-all">
                        {(rule.AllowedOrigin || []).join(", ")}
                      </code>
                    </div>
                    <div className="text-muted-foreground flex flex-wrap gap-x-3 gap-y-0.5">
                      <span>Methods: {(rule.AllowedMethod || []).join(", ")}</span>
                      {rule.AllowedHeader && rule.AllowedHeader.length > 0 && (
                        <span>Headers: {rule.AllowedHeader.join(", ")}</span>
                      )}
                      {rule.ExposeHeader && rule.ExposeHeader.length > 0 && (
                        <span>Expose: {rule.ExposeHeader.join(", ")}</span>
                      )}
                      {typeof rule.MaxAgeSeconds === "number" && (
                        <span>Max-Age: {rule.MaxAgeSeconds}s</span>
                      )}
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 shrink-0 text-destructive hover:text-destructive"
                    onClick={() => handleDeleteRule(idx)}
                    disabled={updateBucket.isPending}
                    title="Delete CORS rule"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex items-center text-xs text-yellow-600">
              <X className="w-3.5 h-3.5 mr-1.5" /> No CORS rules configured
            </div>
          )}
        </div>

        <div className="space-y-3 pt-1">
          <h4 className="text-sm font-medium">Quick Web Upload Policy</h4>
          <div className="flex items-center space-x-2">
            <Switch
              id="admin-cors-allow-all"
              checked={allowAllOrigins}
              onCheckedChange={setAllowAllOrigins}
            />
            <Label htmlFor="admin-cors-allow-all" className="text-sm font-normal">
              Allow all origins (<code>*</code>)
            </Label>
          </div>
          {!allowAllOrigins && (
            <p className="text-xs text-muted-foreground pl-10">
              Origin: <code className="bg-muted px-1 rounded">{typeof window !== "undefined" ? window.location.origin : ""}</code>
            </p>
          )}
          <Button size="sm" onClick={handleApplyQuickPolicy} disabled={updateBucket.isPending}>
            {updateBucket.isPending ? "Saving..." : "Apply Web Upload CORS Policy"}
          </Button>
        </div>

        <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
          <DialogContent className="sm:max-w-[520px]">
            <DialogHeader>
              <DialogTitle>Add CORS Rule</DialogTitle>
              <DialogDescription>
                Define a custom Cross-Origin Resource Sharing rule for this bucket.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-3 py-2">
              <div className="grid gap-1.5">
                <Label htmlFor="cors-id">Rule ID (optional)</Label>
                <Input
                  id="cors-id"
                  value={ruleId}
                  onChange={(e) => setRuleId(e.target.value)}
                  placeholder="e.g. frontend-app"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="cors-origins">Allowed Origins (comma-separated)</Label>
                <Input
                  id="cors-origins"
                  value={originsText}
                  onChange={(e) => setOriginsText(e.target.value)}
                  placeholder="*, https://app.example.com"
                />
              </div>
              <div className="grid gap-1.5">
                <Label>Allowed Methods</Label>
                <div className="flex flex-wrap gap-2">
                  {VALID_CORS_METHODS.map((method) => {
                    const active = selectedMethods.includes(method)
                    return (
                      <Button
                        key={method}
                        type="button"
                        size="sm"
                        variant={active ? "default" : "outline"}
                        className="h-7 px-2.5 text-xs"
                        onClick={() => toggleMethod(method)}
                      >
                        {method}
                      </Button>
                    )
                  })}
                </div>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="cors-headers">Allowed Headers (comma-separated, optional)</Label>
                <Input
                  id="cors-headers"
                  value={headersText}
                  onChange={(e) => setHeadersText(e.target.value)}
                  placeholder="*"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="cors-expose">Expose Headers (comma-separated, optional)</Label>
                <Input
                  id="cors-expose"
                  value={exposeHeadersText}
                  onChange={(e) => setExposeHeadersText(e.target.value)}
                  placeholder="ETag"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="cors-max-age">Max Age Seconds (optional)</Label>
                <Input
                  id="cors-max-age"
                  type="number"
                  min={0}
                  value={maxAgeText}
                  onChange={(e) => setMaxAgeText(e.target.value)}
                  placeholder="3000"
                />
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsAddOpen(false)}>Cancel</Button>
              <Button onClick={handleAddCustomRule} disabled={updateBucket.isPending}>Add Rule</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  )
}
