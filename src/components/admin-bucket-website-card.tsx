"use client"

import { useEffect, useState } from "react"
import { toast } from "sonner"
import { AlertTriangle, Copy, Globe, Plus, Save, Trash2 } from "lucide-react"
import {
  useUpdateBucket,
  type BucketInfo,
  type BucketWebsiteAccess,
  type WebsiteRoutingRule,
} from "@/hooks/use-garage"
import {
  normalizeWebsiteRoutingRuleInput,
  websiteRoutingRulesEqual,
} from "@/lib/garage-v23"
import {
  buildDisableWebsitePayload,
  normalizeBucketWebsite,
  verifyWebsiteDisableResult,
  verifyWebsiteUpdateResult,
  willTriggerBeta1NullErrorDocumentQuirk,
} from "@/lib/garage-v30"
import { config } from "@/config"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

interface AdminBucketWebsiteCardProps {
  bucket: BucketInfo
  supportsRoutingRules?: boolean
  preservesConfigOnDisable?: boolean
}

export function AdminBucketWebsiteCard({
  bucket,
  supportsRoutingRules = true,
  preservesConfigOnDisable = false,
}: AdminBucketWebsiteCardProps) {
  const updateBucket = useUpdateBucket()
  const website = normalizeBucketWebsite(bucket)
  const effectivePreservesOnDisable = preservesConfigOnDisable || website.isV3Schema
  const [indexDocument, setIndexDocument] = useState(website.indexDocument || "index.html")
  const [errorDocument, setErrorDocument] = useState(website.errorDocument || "")
  const [isAddRuleOpen, setIsAddRuleOpen] = useState(false)
  const [isDisableConfirmOpen, setIsDisableConfirmOpen] = useState(false)

  // Routing rule dialog state
  const [keyPrefixEquals, setKeyPrefixEquals] = useState("")
  const [httpErrorCode, setHttpErrorCode] = useState("")
  const [protocol, setProtocol] = useState<string>("none")
  const [hostName, setHostName] = useState("")
  const [replaceKeyPrefixWith, setReplaceKeyPrefixWith] = useState("")
  const [replaceKeyWith, setReplaceKeyWith] = useState("")
  const [httpRedirectCode, setHttpRedirectCode] = useState("")

  useEffect(() => {
    setIndexDocument(website.indexDocument || "index.html")
    setErrorDocument(website.errorDocument || "")
  }, [website.indexDocument, website.errorDocument])

  const routingRules: WebsiteRoutingRule[] = website.routingRules
  const nullErrorQuirkOnDocSave = willTriggerBeta1NullErrorDocumentQuirk(
    website,
    errorDocument.trim() || null,
    effectivePreservesOnDisable
  )
  const nullErrorQuirkOnRoutingMutation = willTriggerBeta1NullErrorDocumentQuirk(
    website,
    website.errorDocument,
    effectivePreservesOnDisable
  )

  // Unified write + full-config verification helper shared by Enable, Save Documents, and Routing Rules.
  const applyWebsiteUpdate = async (params: {
    actionLabel: string
    successMessage: string
    payload: BucketWebsiteAccess
    expected: {
      enabled: boolean
      indexDocument?: string | null
      errorDocument?: string | null
      routingRules?: WebsiteRoutingRule[]
    }
    errorFallback: string
  }): Promise<boolean> => {
    const beforeWeb = normalizeBucketWebsite(bucket)
    try {
      const updated = await updateBucket.mutateAsync({
        id: bucket.id,
        websiteAccess: params.payload,
      })
      const updatedWeb = normalizeBucketWebsite(updated)
      const verification = verifyWebsiteUpdateResult({
        actionLabel: params.actionLabel,
        successMessage: params.successMessage,
        before: beforeWeb,
        expected: params.expected,
        after: updatedWeb,
        preservesConfigOnDisable: effectivePreservesOnDisable,
        routingRulesEqual: websiteRoutingRulesEqual,
      })
      if (verification.status === "failed") {
        toast.error(verification.message)
        return false
      }
      if (verification.status === "ok") {
        toast.success(verification.message)
      } else {
        toast.warning(verification.message)
      }
      return true
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : params.errorFallback
      toast.error(msg)
      return false
    }
  }

  const handleWebsiteSwitchChange = async (checked: boolean) => {
    if (!checked) {
      setIsDisableConfirmOpen(true)
      return
    }
    const targetIndex = indexDocument.trim() || "index.html"
    const targetError = errorDocument.trim() || null
    await applyWebsiteUpdate({
      actionLabel: "Website access enabled",
      successMessage: "Website access enabled",
      payload: {
        enabled: true,
        indexDocument: targetIndex,
        errorDocument: targetError,
      },
      expected: {
        enabled: true,
        indexDocument: targetIndex,
        errorDocument: targetError,
      },
      errorFallback: "Failed to enable website access",
    })
  }

  const handleConfirmDisableWebsite = async () => {
    const beforeWeb = normalizeBucketWebsite(bucket)
    const disablePayload = buildDisableWebsitePayload(beforeWeb, effectivePreservesOnDisable)
    try {
      const updated = await updateBucket.mutateAsync({
        id: bucket.id,
        websiteAccess: disablePayload,
      })
      const updatedWeb = normalizeBucketWebsite(updated)
      const verification = verifyWebsiteDisableResult({
        before: beforeWeb,
        after: updatedWeb,
        preservesConfigOnDisable: effectivePreservesOnDisable,
        routingRulesEqual: websiteRoutingRulesEqual,
      })
      if (verification.status === "not_disabled") {
        toast.error(verification.message)
        return
      }
      setIsDisableConfirmOpen(false)
      if (verification.status === "ok") {
        toast.success(verification.message)
      } else {
        toast.warning(verification.message)
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Failed to disable website access"
      toast.error(msg)
    }
  }

  // Saves only indexDocument & errorDocument while OMITTING routingRules so Garage preserves
  // server-side routingRules without re-submitting a potentially stale array (also safe on v2.1/v2.2).
  const handleSaveDocuments = async () => {
    const trimmedIndex = indexDocument.trim()
    if (!trimmedIndex) {
      toast.error("Index document is required when website access is enabled")
      return
    }
    const nextErrorDoc = errorDocument.trim() || null
    await applyWebsiteUpdate({
      actionLabel: "Website documents saved",
      successMessage: "Website documents saved",
      payload: {
        enabled: true,
        indexDocument: trimmedIndex,
        errorDocument: nextErrorDoc,
      },
      expected: {
        enabled: true,
        indexDocument: trimmedIndex,
        errorDocument: nextErrorDoc,
      },
      errorFallback: "Failed to save website documents",
    })
  }

  const saveRoutingRules = async (
    nextRoutingRules: WebsiteRoutingRule[],
    successMsg: string
  ): Promise<boolean> => {
    // Always preserve server-saved index/error documents so adding/deleting a routing rule
    // never accidentally commits unsaved local form input from the documents editor.
    const currentIndex = website.indexDocument || "index.html"
    const currentError = website.errorDocument ?? null
    return applyWebsiteUpdate({
      actionLabel: successMsg,
      successMessage: successMsg,
      payload: {
        enabled: true,
        indexDocument: currentIndex,
        errorDocument: currentError,
        routingRules: nextRoutingRules,
      },
      expected: {
        enabled: true,
        indexDocument: currentIndex,
        errorDocument: currentError,
        routingRules: nextRoutingRules,
      },
      errorFallback: "Failed to save website routing rules",
    })
  }

  const handleAddRoutingRule = async () => {
    try {
      const rule = normalizeWebsiteRoutingRuleInput({
        keyPrefixEquals,
        httpErrorCodeReturnedEquals: httpErrorCode.trim() === "" ? null : Number(httpErrorCode),
        protocol: protocol === "none" ? undefined : protocol,
        hostName,
        replaceKeyPrefixWith,
        replaceKeyWith,
        httpRedirectCode: httpRedirectCode.trim() === "" ? null : Number(httpRedirectCode),
      })
      const ok = await saveRoutingRules([...routingRules, rule], "Website routing rule added")
      if (!ok) return
      setIsAddRuleOpen(false)
      setKeyPrefixEquals("")
      setHttpErrorCode("")
      setProtocol("none")
      setHostName("")
      setReplaceKeyPrefixWith("")
      setReplaceKeyWith("")
      setHttpRedirectCode("")
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Invalid routing rule"
      toast.error(msg)
    }
  }

  const handleDeleteRoutingRule = async (index: number) => {
    const nextRules = routingRules.filter((_, i) => i !== index)
    await saveRoutingRules(nextRules, "Website routing rule removed")
  }

  const handleCopyUrl = async () => {
    const url = `http://${bucket.globalAliases?.[0] || bucket.id}${config.garageWebsiteDomain}`
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url)
        toast.success("URL copied to clipboard")
        return
      }
      throw new Error("Clipboard unavailable")
    } catch {
      const textArea = document.createElement("textarea")
      textArea.value = url
      textArea.style.position = "fixed"
      textArea.style.left = "-9999px"
      document.body.appendChild(textArea)
      textArea.focus()
      textArea.select()
      try {
        document.execCommand("copy")
        toast.success("URL copied to clipboard")
      } catch {
        toast.error("Failed to copy URL")
      }
      document.body.removeChild(textArea)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Globe className="w-4 h-4" /> General & Website
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <Label>Bucket ID</Label>
          <div className="font-mono text-xs bg-muted p-2 rounded break-all">{bucket.id}</div>
        </div>

        <div className="flex items-center justify-between pt-2 border-t">
          <Label htmlFor="website-access">Website Access</Label>
          <Switch
            id="website-access"
            checked={website.enabled}
            disabled={updateBucket.isPending}
            onCheckedChange={handleWebsiteSwitchChange}
          />
        </div>

        {!website.enabled &&
          effectivePreservesOnDisable &&
          (website.indexDocument || website.errorDocument || routingRules.length > 0) && (
            <div className="rounded-md border bg-muted/30 p-2.5 text-xs text-muted-foreground space-y-0.5">
              <div className="font-medium text-foreground">
                Saved website configuration preserved (Garage v3.0+):
              </div>
              <div>
                Index: <code>{website.indexDocument || "index.html"}</code>
                {website.errorDocument && (
                  <>
                    {" "}· Error: <code>{website.errorDocument}</code>
                  </>
                )}
                {" "}· Routing rules: <strong>{routingRules.length}</strong>
              </div>
              {willTriggerBeta1NullErrorDocumentQuirk(website, website.errorDocument, effectivePreservesOnDisable) && (
                <div className="text-amber-700 dark:text-amber-300 pt-1">
                  Note (Garage v3.0.0-beta1): Re-enabling Website while Error Document is unset may
                  default Error Document to <code>{website.indexDocument}</code>.
                </div>
              )}
            </div>
          )}

        {website.enabled && (
          <div className="space-y-4 pt-2 border-t">
            <div className="space-y-2">
              <Label>Website URL</Label>
              <div className="font-mono text-xs bg-muted p-2 rounded flex items-center justify-between">
                <span className="truncate mr-2">
                  http://{bucket.globalAliases?.[0] || bucket.id}{config.garageWebsiteDomain}
                </span>
                <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={handleCopyUrl}>
                  <Copy className="h-3 w-3" />
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Configured domain: <code>{config.garageWebsiteDomain}</code>
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="web-index-doc">Index Document</Label>
                <Input
                  id="web-index-doc"
                  value={indexDocument}
                  onChange={(e) => setIndexDocument(e.target.value)}
                  placeholder="index.html"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="web-error-doc">Error Document (optional)</Label>
                <Input
                  id="web-error-doc"
                  value={errorDocument}
                  onChange={(e) => setErrorDocument(e.target.value)}
                  placeholder="error.html"
                />
              </div>
            </div>

            {nullErrorQuirkOnDocSave && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                Note (Garage v3.0.0-beta1): Saving with an empty Error Document may default Error
                Document to the previous Index Document (<code>{website.indexDocument}</code>) due
                to an upstream beta1 quirk. Set an explicit Error Document to avoid this.
              </p>
            )}

            <Button
              size="sm"
              variant="secondary"
              disabled={updateBucket.isPending}
              onClick={handleSaveDocuments}
            >
              <Save className="w-3.5 h-3.5 mr-1.5" /> Save Website Documents
            </Button>

            <div className="space-y-2 pt-2 border-t">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Label className="text-sm">Routing Rules ({routingRules.length})</Label>
                  <Badge variant="secondary" className="text-[10px] font-normal">v2.3+</Badge>
                </div>
                {supportsRoutingRules && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => setIsAddRuleOpen(true)}
                    disabled={updateBucket.isPending}
                  >
                    <Plus className="w-3 h-3 mr-1" /> Add Rule
                  </Button>
                )}
              </div>

              {supportsRoutingRules && nullErrorQuirkOnRoutingMutation && (
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  Note (Garage v3.0.0-beta1): Because Error Document is currently unset, adding or
                  removing a routing rule may also set Error Document to{" "}
                  <code>{website.indexDocument}</code>. Set an explicit Error Document first if you
                  want to control it.
                </p>
              )}

              {!supportsRoutingRules ? (
                <p className="text-xs text-muted-foreground">
                  Website Routing Rules require Garage v2.3.0 or newer.
                </p>
              ) : routingRules.length === 0 ? (
                <p className="text-xs text-muted-foreground">No website redirect routing rules configured.</p>
              ) : (
                <div className="space-y-2">
                  {routingRules.map((rule, idx) => (
                    <div
                      key={idx}
                      className="rounded border bg-muted/30 p-2.5 text-xs flex items-start justify-between gap-2"
                    >
                      <div className="space-y-1 min-w-0">
                        <div>
                          <span className="font-medium">When: </span>
                          {rule.Condition?.KeyPrefixEquals && (
                            <span className="mr-2">
                              prefix=<code>{rule.Condition.KeyPrefixEquals}</code>
                            </span>
                          )}
                          {typeof rule.Condition?.HttpErrorCodeReturnedEquals === "number" && (
                            <span>
                              HTTP <code>{rule.Condition.HttpErrorCodeReturnedEquals}</code>
                            </span>
                          )}
                          {!rule.Condition?.KeyPrefixEquals &&
                            typeof rule.Condition?.HttpErrorCodeReturnedEquals !== "number" && (
                              <span className="text-muted-foreground">Always</span>
                            )}
                        </div>
                        <div className="text-muted-foreground flex flex-wrap gap-x-2">
                          <span className="font-medium text-foreground">Redirect:</span>
                          {rule.Redirect.Protocol && <span>{rule.Redirect.Protocol}://</span>}
                          {rule.Redirect.HostName && <code>{rule.Redirect.HostName}</code>}
                          {rule.Redirect.ReplaceKeyPrefixWith && (
                            <span>prefix → <code>{rule.Redirect.ReplaceKeyPrefixWith}</code></span>
                          )}
                          {rule.Redirect.ReplaceKeyWith && (
                            <span>key → <code>{rule.Redirect.ReplaceKeyWith}</code></span>
                          )}
                          {typeof rule.Redirect.HttpRedirectCode === "number" && (
                            <Badge variant="outline" className="text-[10px] h-4 px-1">
                              {rule.Redirect.HttpRedirectCode}
                            </Badge>
                          )}
                        </div>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 shrink-0 text-destructive hover:text-destructive"
                        onClick={() => handleDeleteRoutingRule(idx)}
                        disabled={updateBucket.isPending}
                        title="Delete routing rule"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        <Dialog
          open={isDisableConfirmOpen}
          onOpenChange={(open) => {
            if (!open && updateBucket.isPending) return
            setIsDisableConfirmOpen(open)
          }}
        >
          <DialogContent
            className="sm:max-w-[460px]"
            onEscapeKeyDown={(e) => {
              if (updateBucket.isPending) e.preventDefault()
            }}
            onPointerDownOutside={(e) => {
              if (updateBucket.isPending) e.preventDefault()
            }}
          >
            <DialogHeader>
              <DialogTitle className={`flex items-center gap-2 ${effectivePreservesOnDisable ? "" : "text-destructive"}`}>
                <AlertTriangle className="w-5 h-5" /> Disable Website Access?
              </DialogTitle>
              <DialogDescription>
                {effectivePreservesOnDisable
                  ? "Public HTTP website serving will stop immediately. On Garage v3.0+, your index/error documents and routing rules are preserved if you re-enable website access later."
                  : "In Garage v2.x, disabling website access permanently clears the bucket's website configuration. Re-enabling later will not restore your previous settings."}
              </DialogDescription>
            </DialogHeader>
            <div className="rounded-md border p-3 bg-muted/40 text-xs space-y-1.5">
              <div className="font-medium text-foreground">
                {effectivePreservesOnDisable
                  ? "Configuration that will be preserved while disabled:"
                  : "The following configuration will be cleared:"}
              </div>
              <ul className="list-disc list-inside text-muted-foreground space-y-1">
                <li>Index document: <code>{website.indexDocument || "index.html"}</code></li>
                {website.errorDocument && (
                  <li>Error document: <code>{website.errorDocument}</code></li>
                )}
                <li>
                  Routing rules: <strong>{routingRules.length}</strong> rule(s)
                </li>
              </ul>
              {effectivePreservesOnDisable && !website.errorDocument && (
                <p className="text-amber-700 dark:text-amber-300 pt-1">
                  Note: Due to a known Garage v3.0.0-beta1 Admin API quirk, disabling Website when
                  Error Document is unset may default Error Document to{" "}
                  <code>{website.indexDocument || "index.html"}</code>.
                </p>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" disabled={updateBucket.isPending} onClick={() => setIsDisableConfirmOpen(false)}>
                Cancel
              </Button>
              <Button
                variant={effectivePreservesOnDisable ? "default" : "destructive"}
                disabled={updateBucket.isPending}
                onClick={handleConfirmDisableWebsite}
              >
                {updateBucket.isPending
                  ? "Disabling..."
                  : effectivePreservesOnDisable
                    ? "Disable Website"
                    : "Disable & Clear Config"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog
          open={isAddRuleOpen}
          onOpenChange={(open) => {
            if (!open && updateBucket.isPending) return
            setIsAddRuleOpen(open)
          }}
        >
          <DialogContent
            className="sm:max-w-[520px]"
            onEscapeKeyDown={(e) => {
              if (updateBucket.isPending) e.preventDefault()
            }}
            onPointerDownOutside={(e) => {
              if (updateBucket.isPending) e.preventDefault()
            }}
          >
            <DialogHeader>
              <DialogTitle>Add Website Routing Rule</DialogTitle>
              <DialogDescription>
                Redirect matching website requests (Garage v2.3+).
              </DialogDescription>
            </DialogHeader>
            {nullErrorQuirkOnRoutingMutation && (
              <div className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2.5 text-xs text-amber-900 dark:text-amber-200">
                Note (Garage v3.0.0-beta1): Error Document is currently unset, so adding a routing
                rule may also default Error Document to <code>{website.indexDocument}</code>.
              </div>
            )}
            <div className="grid gap-3 py-2">
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="rr-prefix">Condition: Key Prefix</Label>
                  <Input
                    id="rr-prefix"
                    value={keyPrefixEquals}
                    onChange={(e) => setKeyPrefixEquals(e.target.value)}
                    placeholder="e.g. docs/old/"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="rr-err">Condition: HTTP Error Code</Label>
                  <Input
                    id="rr-err"
                    type="number"
                    min={400}
                    max={599}
                    value={httpErrorCode}
                    onChange={(e) => setHttpErrorCode(e.target.value)}
                    placeholder="e.g. 404"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="rr-proto">Redirect: Protocol</Label>
                  <Select value={protocol} onValueChange={setProtocol}>
                    <SelectTrigger id="rr-proto">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">Keep current</SelectItem>
                      <SelectItem value="https">https</SelectItem>
                      <SelectItem value="http">http</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="rr-code">Redirect: HTTP Status (3xx)</Label>
                  <Input
                    id="rr-code"
                    type="number"
                    min={300}
                    max={399}
                    value={httpRedirectCode}
                    onChange={(e) => setHttpRedirectCode(e.target.value)}
                    placeholder="e.g. 301"
                  />
                </div>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="rr-host">Redirect: HostName (optional)</Label>
                <Input
                  id="rr-host"
                  value={hostName}
                  onChange={(e) => setHostName(e.target.value)}
                  placeholder="e.g. example.com"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="rr-rep-prefix">Replace Key Prefix With</Label>
                  <Input
                    id="rr-rep-prefix"
                    value={replaceKeyPrefixWith}
                    onChange={(e) => setReplaceKeyPrefixWith(e.target.value)}
                    placeholder="e.g. docs/new/"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="rr-rep-key">Or Replace Full Key With</Label>
                  <Input
                    id="rr-rep-key"
                    value={replaceKeyWith}
                    onChange={(e) => setReplaceKeyWith(e.target.value)}
                    placeholder="e.g. index.html"
                  />
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsAddRuleOpen(false)}>Cancel</Button>
              <Button onClick={handleAddRoutingRule} disabled={updateBucket.isPending}>Add Rule</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  )
}
