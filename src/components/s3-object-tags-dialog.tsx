"use client"

import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Loader2, Plus, Tag, Trash2 } from "lucide-react"
import { toast } from "sonner"
import type { S3Credentials } from "@/lib/auth-context"
import {
  MAX_OBJECT_TAGS,
  normalizeObjectTagsInput,
  type S3ObjectTag,
} from "@/lib/garage-v30"

interface S3ObjectTagsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  bucketName: string
  objectKey: string | null
  config: S3Credentials | null
  canWrite: boolean
}

export function S3ObjectTagsDialog({
  open,
  onOpenChange,
  bucketName,
  objectKey,
  config,
  canWrite,
}: S3ObjectTagsDialogProps) {
  const [tags, setTags] = useState<S3ObjectTag[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [unsupported, setUnsupported] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [tagKey, setTagKey] = useState("")
  const [tagValue, setTagValue] = useState("")

  const writeInFlightRef = useRef(false)

  useEffect(() => {
    if (!open || !objectKey || !config) {
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setUnsupported(false)
    setLoadError(null)
    setTags([])
    setTagKey("")
    setTagValue("")

    fetch("/api/s3", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "getObjectTagging",
        config,
        params: { bucket: bucketName, key: objectKey },
      }),
      signal: controller.signal,
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}))
        if (controller.signal.aborted) return
        if (res.status === 501 || data?.code === "NOT_IMPLEMENTED") {
          setUnsupported(true)
          return
        }
        if (!res.ok) {
          setLoadError(data?.error || `Failed to load object tags (${res.status})`)
          return
        }
        setTags(Array.isArray(data?.tags) ? data.tags : [])
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        const msg = err instanceof Error ? err.message : "Failed to load object tags"
        setLoadError(msg)
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false)
        }
      })

    return () => {
      controller.abort()
    }
  }, [open, objectKey, bucketName, config])

  const persistTags = async (nextTags: S3ObjectTag[], successMsg: string): Promise<boolean> => {
    if (!config || !objectKey || writeInFlightRef.current) return false
    const validated = normalizeObjectTagsInput(nextTags)
    if (!validated.ok) {
      toast.error(validated.error)
      return false
    }

    writeInFlightRef.current = true
    setSaving(true)
    try {
      const action = validated.tags.length === 0 ? "deleteObjectTagging" : "putObjectTagging"
      const res = await fetch("/api/s3", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          config,
          params:
            action === "deleteObjectTagging"
              ? { bucket: bucketName, key: objectKey }
              : { bucket: bucketName, key: objectKey, tags: validated.tags },
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.status === 501 || data?.code === "NOT_IMPLEMENTED") {
        setUnsupported(true)
        toast.error("Object tagging requires Garage v3.0.0+")
        return false
      }
      if (!res.ok) {
        toast.error(data?.error || `Failed to update object tags (${res.status})`)
        return false
      }
      setTags(Array.isArray(data?.tags) ? data.tags : validated.tags)
      toast.success(successMsg)
      return true
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to update object tags"
      toast.error(msg)
      return false
    } finally {
      writeInFlightRef.current = false
      setSaving(false)
    }
  }

  const handleAddOrUpdate = async () => {
    const k = tagKey.trim()
    if (!k) {
      toast.error("Tag key is required")
      return
    }
    const existingIdx = tags.findIndex((t) => t.Key === k)
    const nextTags =
      existingIdx >= 0
        ? tags.map((t, i) => (i === existingIdx ? { Key: k, Value: tagValue } : t))
        : [...tags, { Key: k, Value: tagValue }]

    const ok = await persistTags(
      nextTags,
      existingIdx >= 0 ? `Updated tag "${k}"` : `Added tag "${k}"`
    )
    if (ok) {
      setTagKey("")
      setTagValue("")
    }
  }

  const handleDeleteTag = async (keyToDelete: string) => {
    const nextTags = tags.filter((t) => t.Key !== keyToDelete)
    await persistTags(nextTags, `Removed tag "${keyToDelete}"`)
  }

  const handleClearAll = async () => {
    if (tags.length === 0) return
    await persistTags([], "Cleared all object tags")
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && saving) return
        onOpenChange(nextOpen)
      }}
    >
      <DialogContent
        className="max-w-lg"
        onEscapeKeyDown={(e) => {
          if (saving) e.preventDefault()
        }}
        onPointerDownOutside={(e) => {
          if (saving) e.preventDefault()
        }}
        onInteractOutside={(e) => {
          if (saving) e.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Tag className="h-4 w-4" /> Object Tags
          </DialogTitle>
          <DialogDescription className="font-mono text-xs break-all">
            {bucketName}/{objectKey ?? ""}
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex items-center justify-center py-8 text-sm text-muted-foreground gap-2">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading object tags...
          </div>
        ) : unsupported ? (
          <div className="rounded-md border bg-muted/40 p-4 text-sm text-muted-foreground">
            Object tagging (<code>GetObjectTagging</code> / <code>PutObjectTagging</code> /{" "}
            <code>DeleteObjectTagging</code>) is not supported by this Garage server. Upgrade to{" "}
            <strong>Garage v3.0.0+</strong> to manage object tags.
          </div>
        ) : loadError ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
            {loadError}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {tags.length} / {MAX_OBJECT_TAGS} tags
              </span>
              {canWrite && tags.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                  onClick={handleClearAll}
                  disabled={saving}
                >
                  Clear All
                </Button>
              )}
            </div>

            {tags.length === 0 ? (
              <div className="text-center py-4 text-sm text-muted-foreground border rounded-md bg-muted/20">
                No tags on this object.
              </div>
            ) : (
              <div className="flex flex-wrap gap-2 max-h-48 overflow-y-auto p-1">
                {tags.map((tag) => (
                  <Badge
                    key={tag.Key}
                    variant="secondary"
                    className="flex items-center gap-1.5 py-1 px-2.5 text-xs font-mono max-w-full"
                  >
                    <span className="font-semibold break-all">{tag.Key}</span>
                    <span className="text-muted-foreground">=</span>
                    <span className="break-all">
                      {tag.Value === "" ? <em className="text-muted-foreground">(empty)</em> : tag.Value}
                    </span>
                    {canWrite && (
                      <button
                        type="button"
                        onClick={() => handleDeleteTag(tag.Key)}
                        disabled={saving}
                        className="ml-1 text-muted-foreground hover:text-destructive disabled:opacity-50"
                        title={`Remove tag ${tag.Key}`}
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </Badge>
                ))}
              </div>
            )}

            {canWrite ? (
              <div className="border-t pt-4 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="grid gap-1.5">
                    <Label htmlFor="obj-tag-key" className="text-xs">
                      Key (1–128 chars)
                    </Label>
                    <Input
                      id="obj-tag-key"
                      placeholder="e.g. retention"
                      value={tagKey}
                      onChange={(e) => setTagKey(e.target.value)}
                      maxLength={128}
                      disabled={saving}
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="obj-tag-val" className="text-xs">
                      Value (0–256 chars)
                    </Label>
                    <Input
                      id="obj-tag-val"
                      placeholder="e.g. 30d"
                      value={tagValue}
                      onChange={(e) => setTagValue(e.target.value)}
                      maxLength={256}
                      disabled={saving}
                    />
                  </div>
                </div>
                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleAddOrUpdate}
                    disabled={saving || !tagKey.trim()}
                  >
                    {saving ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> Saving...
                      </>
                    ) : (
                      <>
                        <Plus className="h-3.5 w-3.5 mr-1" />
                        {tags.some((t) => t.Key === tagKey.trim()) ? "Update Tag" : "Add Tag"}
                      </>
                    )}
                  </Button>
                </div>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground border-t pt-3">
                Read-only S3 access: write permission is required to modify object tags.
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
