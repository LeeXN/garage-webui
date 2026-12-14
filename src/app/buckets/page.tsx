"use client"

import { useBucketsPage, useCreateBucket, useDeleteBucket } from "@/hooks/use-garage"
import { Button } from "@/components/ui/button"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useState, useEffect, useRef } from "react"
import { Trash2, Plus, Settings, FolderOpen, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import Link from "next/link"
import { toast } from "sonner"
import { useAuth } from "@/lib/auth-context"
import { formatBytes } from "@/lib/utils"
import { createS3PageEnrichController } from "@/lib/garage-v25"

interface S3BucketInfo {
    id: string
    globalAliases: string[]
    localAliases: string[]
    websiteAccess: boolean
    quotas: {
        maxSize: number | null
        maxObjects: number | null
    } | null
    objects: number | null
    bytes: number | null
}

export default function BucketsPage() {
  const { mode, s3Credentials } = useAuth()
  
  // Admin Mode Pagination State (inclusive keyset pagination for Garage v2.5+ /v2/ListBucketsInfo)
  const [pageSize, setPageSize] = useState(50)
  const [pageOffsets, setPageOffsets] = useState<Array<string | null>>([null])
  const currentPageIndex = pageOffsets.length - 1
  const currentOffset = pageOffsets[currentPageIndex] ?? null

  // Admin Mode Hooks
  const {
    data: adminBucketsPage,
    isLoading: adminLoading,
    isFetching: adminFetching,
    error: adminError,
  } = useBucketsPage({
    offset: currentOffset,
    pageSize,
    enabled: mode === "ADMIN",
  })
  const adminBuckets = adminBucketsPage?.items
  const createBucket = useCreateBucket()
  const deleteBucket = useDeleteBucket()

  // If the last item on a page > 1 was deleted, step back cleanly to the previous page
  useEffect(() => {
    if (
      mode === "ADMIN" &&
      !adminLoading &&
      !adminFetching &&
      !adminError &&
      currentPageIndex > 0 &&
      adminBuckets &&
      adminBuckets.length === 0
    ) {
      setPageOffsets((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev))
    }
  }, [mode, adminLoading, adminFetching, adminError, currentPageIndex, adminBuckets])
  
  // S3 Mode State
  const [s3Buckets, setS3Buckets] = useState<S3BucketInfo[]>([])
  const [s3PageIndex, setS3PageIndex] = useState(0)
  const [s3Loading, setS3Loading] = useState(false)
  const [s3Enriching, setS3Enriching] = useState(false)
  const [s3RetryableCount, setS3RetryableCount] = useState(0)
  const [s3RetryNonce, setS3RetryNonce] = useState(0)
  const [canCreateBucket, setCanCreateBucket] = useState(false)
  const s3EnrichCtrlRef = useRef(createS3PageEnrichController())

  const [isCreateOpen, setIsCreateOpen] = useState(false)
  const [newBucketAlias, setNewBucketAlias] = useState("")

  useEffect(() => {
      if (mode === "S3" && s3Credentials) {
          s3EnrichCtrlRef.current.resetPageVisit("init")
          setS3Enriching(false)
          setS3RetryableCount(0)
          setS3PageIndex(0)
          const fetchS3Buckets = async () => {
              setS3Loading(true)
              try {
                  const res = await fetch("/api/s3", {
                      method: "POST",
                      body: JSON.stringify({
                          action: "listBuckets",
                          config: s3Credentials
                      })
                  })
                  
                  if (!res.ok) {
                      const err = await res.json().catch(() => ({}))
                      throw new Error(err.error || res.statusText)
                  }

                  const data = await res.json()
                  
                  const mappedBuckets: S3BucketInfo[] = (data || []).map((b: any) => ({
                      id: b.name || "", 
                      globalAliases: [b.name || ""],
                      localAliases: [],
                      websiteAccess: false, 
                      quotas: b.quotas ?? null, 
                      objects: typeof b.objects === "number" ? b.objects : null, 
                      bytes: typeof b.bytes === "number" ? b.bytes : null 
                  }))
                  setS3Buckets(mappedBuckets)
              } catch (e: any) {
                  toast.error("Failed to list buckets: " + e.message)
              } finally {
                  setS3Loading(false)
              }
          }
          
          const checkPermissions = async () => {
              try {
                  const res = await fetch("/api/s3", {
                      method: "POST",
                      body: JSON.stringify({
                          action: "getKeyPermissions",
                          config: s3Credentials
                      })
                  })
                  if (res.ok) {
                      const data = await res.json()
                      setCanCreateBucket(data.createBucket)
                  }
              } catch (e) {
                  console.warn("Failed to check create bucket permission", e)
              }
          }

          fetchS3Buckets()
          checkPermissions()
      }
  }, [mode, s3Credentials])

  const handleCreate = async () => {
    try {
      if (mode === "S3") {
          const res = await fetch("/api/s3", {
              method: "POST",
              body: JSON.stringify({
                  action: "createBucket",
                  config: s3Credentials,
                  params: { bucket: newBucketAlias }
              })
          })
          if (!res.ok) {
              const err = await res.json().catch(() => ({}))
              throw new Error(err.error || res.statusText)
          }
          // Refresh S3 buckets
          window.location.reload() // Simple reload for now, or refetch
      } else {
          await createBucket.mutateAsync({ alias: newBucketAlias })
      }
      setIsCreateOpen(false)
      setNewBucketAlias("")
      toast.success("Bucket created")
    } catch (error: any) {
      toast.error(error.message || "Failed to create bucket")
    }
  }

  const handleDelete = async (id: string) => {
    if (!confirm("Are you sure you want to delete this bucket?")) return
    try {
      await deleteBucket.mutateAsync(id)

      toast.success("Bucket deleted")
    } catch (error: any) {
      toast.error(error.message || "Failed to delete bucket")
    }
  }

  // On-demand per-page stats enrichment for S3 buckets that exceeded the initial listBuckets time budget
  useEffect(() => {
    const ctrl = s3EnrichCtrlRef.current
    if (mode !== "S3" || !s3Credentials || s3Loading || s3Buckets.length === 0) {
      ctrl.cancelActive((st) => {
        setS3Enriching(st.isEnriching)
        setS3RetryableCount(st.retryableNames.length)
      })
      return
    }

    const pageKey = `${s3PageIndex}:${pageSize}`
    const pageStart = s3PageIndex * pageSize
    const visible = s3Buckets.slice(pageStart, pageStart + pageSize)

    void ctrl.runPageEnrichment({
      pageKey,
      visibleBuckets: visible,
      fetchStats: async (bucketNames, signal) => {
        const res = await fetch("/api/s3", {
          method: "POST",
          signal,
          body: JSON.stringify({
            action: "enrichBucketStats",
            config: s3Credentials,
            params: { bucketNames },
          }),
        })
        if (!res.ok) return null
        const data = await res.json()
        return data?.statsByName || null
      },
      onStateChange: (st) => {
        setS3Enriching(st.isEnriching)
        setS3RetryableCount(st.retryableNames.length)
      },
      onStatsResolved: (statsByName) => {
        setS3Buckets((prev) =>
          prev.map((b) => {
            const st = statsByName[b.id]
            return st
              ? { ...b, objects: st.objects, bytes: st.bytes, quotas: st.quotas }
              : b
          })
        )
      },
    })

    return () => {
      ctrl.cancelActive((st) => {
        setS3Enriching(st.isEnriching)
        setS3RetryableCount(st.retryableNames.length)
      })
    }
  }, [mode, s3Credentials, s3Loading, s3Buckets, s3PageIndex, pageSize, s3RetryNonce])

  const s3TotalPages = Math.max(1, Math.ceil(s3Buckets.length / pageSize))
  const s3PageBuckets = s3Buckets.slice(s3PageIndex * pageSize, (s3PageIndex + 1) * pageSize)
  const displayBuckets = mode === "S3" ? s3PageBuckets : adminBuckets
  const isLoading =
    mode === "S3"
      ? s3Loading
      : adminLoading || (!adminBucketsPage && !adminError)

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-3xl font-bold tracking-tight">Buckets</h1>
        {(mode === "ADMIN" || (mode === "S3" && canCreateBucket)) && (
            <Dialog open={isCreateOpen} onOpenChange={setIsCreateOpen}>
            <DialogTrigger asChild>
                <Button>
                <Plus className="mr-2 h-4 w-4" /> Create Bucket
                </Button>
            </DialogTrigger>
            <DialogContent>
                <DialogHeader>
                <DialogTitle>Create Bucket</DialogTitle>
                <DialogDescription>
                    Enter a global alias for the new bucket.
                </DialogDescription>
                </DialogHeader>
                <div className="grid gap-4 py-4">
                <div className="grid grid-cols-4 items-center gap-4">
                    <Label htmlFor="alias" className="text-right">
                    Alias
                    </Label>
                    <Input
                    id="alias"
                    value={newBucketAlias}
                    onChange={(e) => setNewBucketAlias(e.target.value)}
                    className="col-span-3"
                    />
                </div>
                </div>
                <DialogFooter>
                <Button onClick={handleCreate} disabled={createBucket.isPending}>
                    Create
                </Button>
                </DialogFooter>
            </DialogContent>
            </Dialog>
        )}
      </div>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name / ID</TableHead>
              {mode === "ADMIN" && <TableHead>Global Aliases</TableHead>}
              <TableHead>Objects</TableHead>
              <TableHead>Size</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
                <TableRow>
                    <TableCell colSpan={mode === "ADMIN" ? 5 : 4} className="text-center">Loading...</TableCell>
                </TableRow>
            ) : mode === "ADMIN" && adminError ? (
                <TableRow>
                    <TableCell colSpan={5} className="text-center text-destructive">
                        Failed to load buckets: {(adminError as Error).message || "Unknown error"}
                    </TableCell>
                </TableRow>
            ) : displayBuckets?.length === 0 ? (
                <TableRow>
                    <TableCell colSpan={mode === "ADMIN" ? 5 : 4} className="text-center text-muted-foreground">No buckets found.</TableCell>
                </TableRow>
            ) : (
                displayBuckets?.map((bucket: any) => (
                <TableRow key={bucket.id}>
                    <TableCell className="font-mono text-xs">
                    <Link href={`/buckets/${bucket.globalAliases?.[0] || bucket.id}`} className="hover:underline text-primary">
                        {mode === "S3" ? bucket.id : `${bucket.id.substring(0, 16)}...`}
                    </Link>
                    </TableCell>
                    {mode === "ADMIN" && <TableCell>{bucket.globalAliases?.join(", ") || "-"}</TableCell>}
                    <TableCell>
                    {typeof bucket.objects === "number" ? (
                      <div className="flex flex-col gap-1">
                          <span>
                            {bucket.objects.toLocaleString()}
                            {bucket.quotas?.maxObjects ? ` / ${bucket.quotas.maxObjects.toLocaleString()}` : ""}
                          </span>
                          {bucket.quotas?.maxObjects && (
                          <div className="h-1.5 w-full bg-secondary rounded-full overflow-hidden">
                              <div 
                              className="h-full bg-primary" 
                              style={{ width: `${Math.min(100, (bucket.objects / bucket.quotas.maxObjects) * 100)}%` }}
                              />
                          </div>
                          )}
                      </div>
                    ) : (
                      <span className="text-muted-foreground" title="Usage statistics unavailable">—</span>
                    )}
                    </TableCell>
                    <TableCell>
                    {typeof bucket.bytes === "number" ? (
                      <div className="flex flex-col gap-1">
                          <span>
                            {formatBytes(bucket.bytes)}
                            {bucket.quotas?.maxSize ? ` / ${formatBytes(bucket.quotas.maxSize)}` : ""}
                          </span>
                          {bucket.quotas?.maxSize && (
                          <div className="h-1.5 w-full bg-secondary rounded-full overflow-hidden">
                              <div 
                              className="h-full bg-primary" 
                              style={{ width: `${Math.min(100, (bucket.bytes / bucket.quotas.maxSize) * 100)}%` }}
                              />
                          </div>
                          )}
                      </div>
                    ) : (
                      <span className="text-muted-foreground" title="Usage statistics unavailable">—</span>
                    )}
                    </TableCell>
                    <TableCell className="text-right">
                    <div className="flex justify-end gap-2">
                        <Button variant="ghost" size="icon" asChild title="Browse Objects">
                        <Link href={`/buckets/${bucket.globalAliases?.[0] || bucket.id}/browse`}>
                            <FolderOpen className="h-4 w-4" />
                        </Link>
                        </Button>
                        {mode === "ADMIN" && (
                            <>
                                <Button variant="ghost" size="icon" asChild>
                                <Link href={`/buckets/${bucket.globalAliases?.[0] || bucket.id}/settings`}>
                                    <Settings className="h-4 w-4" />
                                </Link>
                                </Button>
                                <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleDelete(bucket.id)}
                                className="text-destructive hover:text-destructive"
                                >
                                <Trash2 className="h-4 w-4" />
                                </Button>
                            </>
                        )}
                    </div>
                    </TableCell>
                </TableRow>
                ))
            )}
          </TableBody>
        </Table>
      </div>

      {mode === "ADMIN" ? (
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <div className="text-xs text-muted-foreground">
            Page {currentPageIndex + 1}
            {adminBuckets ? ` · Showing ${adminBuckets.length} bucket(s)` : ""}
            {typeof adminBucketsPage?.totalCount === "number"
              ? ` of ${adminBucketsPage.totalCount}`
              : ""}
            {" · Live pagination"}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Per page</span>
            <Select
              value={String(pageSize)}
              onValueChange={(val) => {
                setPageSize(Number(val))
                setPageOffsets([null])
              }}
            >
              <SelectTrigger className="h-8 w-[78px] text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="25">25</SelectItem>
                <SelectItem value="50">50</SelectItem>
                <SelectItem value="100">100</SelectItem>
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              size="sm"
              disabled={currentPageIndex === 0 || adminFetching}
              onClick={() =>
                setPageOffsets((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev))
              }
            >
              <ChevronLeft className="h-4 w-4 mr-1" /> Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!adminBucketsPage?.hasMore || !adminBucketsPage?.nextOffset || adminFetching}
              onClick={() => {
                if (adminBucketsPage?.nextOffset) {
                  setPageOffsets((prev) => [...prev, adminBucketsPage.nextOffset])
                }
              }}
            >
              Next <ChevronRight className="h-4 w-4 ml-1" />
            </Button>
          </div>
        </div>
      ) : (
        s3Buckets.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>
                Page {s3PageIndex + 1} of {s3TotalPages} · Showing {s3PageBuckets.length} of{" "}
                {s3Buckets.length} bucket(s)
                {s3Enriching ? " · Loading stats..." : ""}
              </span>
              {!s3Enriching && s3RetryableCount > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => {
                    s3EnrichCtrlRef.current.clearDeferredForRetry()
                    setS3RetryableCount(0)
                    setS3RetryNonce((n) => n + 1)
                  }}
                >
                  <RefreshCw className="h-3 w-3 mr-1" /> Retry missing stats ({s3RetryableCount})
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">Per page</span>
              <Select
                value={String(pageSize)}
                onValueChange={(val) => {
                  setPageSize(Number(val))
                  setS3PageIndex(0)
                }}
              >
                <SelectTrigger className="h-8 w-[78px] text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="25">25</SelectItem>
                  <SelectItem value="50">50</SelectItem>
                  <SelectItem value="100">100</SelectItem>
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                size="sm"
                disabled={s3PageIndex === 0}
                onClick={() => setS3PageIndex((p) => Math.max(0, p - 1))}
              >
                <ChevronLeft className="h-4 w-4 mr-1" /> Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={s3PageIndex + 1 >= s3TotalPages}
                onClick={() => setS3PageIndex((p) => Math.min(s3TotalPages - 1, p + 1))}
              >
                Next <ChevronRight className="h-4 w-4 ml-1" />
              </Button>
            </div>
          </div>
        )
      )}
    </div>
  )
}


