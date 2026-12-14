"use client"

import { useEffect, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { AlertTriangle, Plus, Tag, Trash2 } from "lucide-react"
import { useUpdateBucket, type BucketInfo } from "@/hooks/use-garage"
import { garageFetch } from "@/lib/api-client"
import {
  MAX_BUCKET_TAGS_ADMIN,
  MAX_BUCKET_TAGS_S3,
  codePointLength,
  executeVerifiedBucketTagsSave,
} from "@/lib/garage-v30"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"

interface AdminBucketTagsCardProps {
  bucket: BucketInfo
  supported?: boolean
}

function cloneNullProtoTags(source: Record<string, string>): Record<string, string> {
  const out = Object.create(null) as Record<string, string>
  for (const key of Object.keys(source)) {
    out[key] = source[key]
  }
  return out
}

export function AdminBucketTagsCard({ bucket, supported = true }: AdminBucketTagsCardProps) {
  const queryClient = useQueryClient()
  const updateBucket = useUpdateBucket()

  const [newKey, setNewKey] = useState("")
  const [newValue, setNewValue] = useState("")
  const [isSaving, setIsSaving] = useState(false)
  const savingRef = useRef(false)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  const currentTags: Record<string, string> =
    bucket.tags && typeof bucket.tags === "object" ? cloneNullProtoTags(bucket.tags) : Object.create(null)
  const tagEntries = Object.keys(currentTags)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((k): [string, string] => [k, currentTags[k]])

  const saveTags = async (nextTags: Record<string, string>, successMsg: string): Promise<boolean> => {
    if (savingRef.current || isSaving || updateBucket.isPending) return false
    savingRef.current = true
    setIsSaving(true)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const outcome = await executeVerifiedBucketTagsSave({
        expectedBucketId: bucket.id,
        baselineTags: currentTags,
        nextTags,
        signal: controller.signal,
        fetchLatestBucket: (signal) =>
          garageFetch<BucketInfo>(`/v2/GetBucketInfo?id=${encodeURIComponent(bucket.id)}`, {
            signal,
          }),
        updateBucketTags: (id, tags) => updateBucket.mutateAsync({ id, tags }),
      })

      if (outcome.status === "stale") {
        if (outcome.latestBucket) {
          queryClient.setQueriesData<BucketInfo>(
            { queryKey: ["bucket"] },
            (prev) => (prev && prev.id === outcome.latestBucket?.id ? outcome.latestBucket : prev)
          )
        }
        await queryClient.invalidateQueries({ queryKey: ["bucket"] })
        toast.error(outcome.reason)
        return false
      }
      if (outcome.status === "not_applied") {
        toast.error(outcome.reason)
        return false
      }
      if (outcome.status === "ok") {
        toast.success(successMsg)
        return true
      }
      return false
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Failed to save bucket tags"
      toast.error(msg)
      return false
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
      }
      savingRef.current = false
      setIsSaving(false)
    }
  }

  const handleAddTag = async (e: React.FormEvent) => {
    e.preventDefault()
    if (newKey.length === 0) {
      toast.error("Tag key is required")
      return
    }
    if (codePointLength(newKey) > 128) {
      toast.error("Tag key exceeds 128 characters")
      return
    }
    if (codePointLength(newValue) > 256) {
      toast.error("Tag value exceeds 256 characters")
      return
    }
    const isUpdate = Object.hasOwn(currentTags, newKey)
    const nextTags = cloneNullProtoTags(currentTags)
    nextTags[newKey] = newValue
    const ok = await saveTags(nextTags, isUpdate ? `Tag "${newKey}" updated` : `Tag "${newKey}" added`)
    if (ok) {
      setNewKey("")
      setNewValue("")
    }
  }

  const handleDeleteTag = async (key: string) => {
    const nextTags = cloneNullProtoTags(currentTags)
    delete nextTags[key]
    await saveTags(nextTags, `Tag "${key}" removed`)
  }

  if (!supported) {
    return (
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <CardTitle className="flex items-center gap-2">
              <Tag className="w-4 h-4" /> Bucket Tags
            </CardTitle>
            <Badge variant="secondary" className="text-[10px] font-normal">
              v3.0+
            </Badge>
          </div>
          <CardDescription>
            Bucket tagging requires Garage v3.0.0 or newer.
          </CardDescription>
        </CardHeader>
      </Card>
    )
  }

  const busy = isSaving || updateBucket.isPending
  const exceedsS3TagLimit = tagEntries.length > MAX_BUCKET_TAGS_S3

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CardTitle className="flex items-center gap-2">
              <Tag className="w-4 h-4" /> Bucket Tags ({tagEntries.length})
            </CardTitle>
            <Badge variant="secondary" className="text-[10px] font-normal">
              v3.0+
            </Badge>
          </div>
          <span className="text-xs text-muted-foreground">
            S3 limit: {MAX_BUCKET_TAGS_S3} · Admin max: {MAX_BUCKET_TAGS_ADMIN}
          </span>
        </div>
        <CardDescription>
          Attach key-value metadata tags via Garage Admin API. Note: Garage v3.0.0-beta1&apos;s S3{" "}
          <code>PutBucketTagging</code> API enforces a {MAX_BUCKET_TAGS_S3}-tag limit.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {exceedsS3TagLimit && (
          <div className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2.5 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>
              This bucket currently has {tagEntries.length} tags, exceeding Garage v3.0.0-beta1&apos;s
              S3 <code>PutBucketTagging</code> limit of {MAX_BUCKET_TAGS_S3} tags. S3 clients
              attempting to rewrite tags via S3 API will fail until reduced to {MAX_BUCKET_TAGS_S3}{" "}
              or fewer.
            </span>
          </div>
        )}

        <form onSubmit={handleAddTag} className="flex flex-wrap gap-2">
          <Input
            placeholder="Key (e.g. env)"
            value={newKey}
            onChange={(e) => setNewKey(e.target.value)}
            className="flex-1 min-w-[140px]"
            disabled={busy}
          />
          <Input
            placeholder="Value (e.g. production)"
            value={newValue}
            onChange={(e) => setNewValue(e.target.value)}
            className="flex-1 min-w-[140px]"
            disabled={busy}
          />
          <Button type="submit" disabled={busy || newKey.length === 0}>
            <Plus className="w-4 h-4 mr-1.5" />
            {Object.hasOwn(currentTags, newKey) ? "Update Tag" : "Save Tag"}
          </Button>
        </form>

        {tagEntries.length === 0 ? (
          <div className="text-xs text-muted-foreground">No tags configured on this bucket.</div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {tagEntries.map(([k, v]) => (
              <div
                key={k}
                className="flex items-center gap-1.5 bg-secondary px-2.5 py-1 rounded-md text-xs"
              >
                <span className="font-mono font-semibold">{k}</span>
                <span className="text-muted-foreground">=</span>
                <span className="font-mono">{v === "" ? '""' : v}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-4 w-4 ml-0.5 text-muted-foreground hover:text-destructive"
                  disabled={busy}
                  title={`Remove tag ${k}`}
                  onClick={() => handleDeleteTag(k)}
                >
                  <Trash2 className="h-3 w-3" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
