"use client"

import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbSeparator } from "@/components/ui/breadcrumb"
import { S3ConfigDialog } from "@/components/s3-config-dialog"
import { ShareDialog } from "@/components/share-dialog"
import { ShareManager } from "@/components/share-manager"
import { S3ObjectTagsDialog } from "@/components/s3-object-tags-dialog"
import { useState, useEffect, useCallback } from "react"
import Link from "next/link"
import { useParams, useSearchParams, useRouter, usePathname } from "next/navigation"
import { toast } from "sonner"
import {
  Folder,
  File,
  Download,
  Trash2,
  Upload,
  Settings,
  Home,
  LogOut,
  RotateCw,
  Search,
  X,
  Copy,
  FolderOpen,
  Database,
  Loader2,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  Square,
  Tag,
} from "lucide-react"
import { format } from "date-fns"
import { formatBytes } from "@/lib/utils"

import { useBucketInfo, useConfigureCors, useKeys } from "@/hooks/use-garage"
import { useAuth, type S3Credentials } from "@/lib/auth-context"
import {
  useObjectSearch,
  type SearchModeOption,
  type SearchScopeOption,
} from "@/hooks/use-object-search"

interface S3Object {
  Key: string
  Size: number
  LastModified: string
  ETag: string
}

interface S3Prefix {
  Prefix: string
}

function getParentPrefix(key: string): string {
  const idx = key.lastIndexOf("/")
  return idx === -1 ? "" : key.slice(0, idx + 1)
}

function getFilename(key: string): string {
  const idx = key.lastIndexOf("/")
  return idx === -1 ? key : key.slice(idx + 1)
}

export default function BucketBrowserPage() {
  const params = useParams()
  const bucketName = params.bucketName as string
  const { data: bucketInfo } = useBucketInfo(bucketName)
  const configureCors = useConfigureCors()
  const { mode, adminToken, s3Credentials } = useAuth()
  const { data: allKeys } = useKeys()

  const [config, setConfig] = useState<S3Credentials | null>(null)
  const [isConfigOpen, setIsConfigOpen] = useState(false)
  const [taggingObjectKey, setTaggingObjectKey] = useState<string | null>(null)

  const searchParams = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const prefix = searchParams.get("prefix") || ""

  const setPrefix = useCallback((newPrefix: string) => {
    const nextParams = new URLSearchParams(searchParams.toString())
    if (newPrefix) {
      nextParams.set("prefix", newPrefix)
    } else {
      nextParams.delete("prefix")
    }
    const qs = nextParams.toString()
    router.push(qs ? `${pathname}?${qs}` : pathname)
  }, [searchParams, pathname, router])

  // Page-by-page directory browser state (avoids unbounded DOM accumulation)
  const [objects, setObjects] = useState<S3Object[]>([])
  const [folders, setFolders] = useState<S3Prefix[]>([])
  const [browsePage, setBrowsePage] = useState(1)
  const [browsePageTokens, setBrowsePageTokens] = useState<(string | null)[]>([null])
  const [listNextToken, setListNextToken] = useState<string | null>(null)
  const [listIsTruncated, setListIsTruncated] = useState(false)
  const [isLoading, setIsLoading] = useState(false)

  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [uploadSpeed, setUploadSpeed] = useState(0)

  const [permissions, setPermissions] = useState({ read: true, write: true, owner: false })

  const search = useObjectSearch({
    bucketName,
    currentPrefix: prefix,
    config,
    adminToken,
  })

  useEffect(() => {
    if (config && bucketName) {
      const checkPerms = async () => {
        try {
          const res = await fetch("/api/s3", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "check-permissions",
              config,
              params: { bucket: bucketName }
            })
          })
          if (res.ok) {
            const perms = await res.json()
            setPermissions(perms)
          }
        } catch (e) {
          console.error("Failed to check permissions", e)
        }
      }
      checkPerms()
    }
  }, [config, bucketName])

  useEffect(() => {
    if (mode === "S3" && s3Credentials) {
      setConfig(s3Credentials)
      setIsConfigOpen(false)
      return
    }

    if (!bucketInfo) return
    const stored = localStorage.getItem(`garage_s3_config_${bucketInfo.id}`)
    if (stored) {
      setConfig(JSON.parse(stored))
    } else {
      setIsConfigOpen(true)
    }
  }, [bucketInfo, mode, s3Credentials])

  const fetchObjects = useCallback(async (continuationToken: string | null = null, targetPage = 1) => {
    if (!config) return
    setIsLoading(true)
    try {
      const res = await fetch("/api/s3", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "list",
          config,
          params: {
            bucket: bucketName,
            prefix,
            delimiter: "/",
            continuationToken: continuationToken || undefined,
          }
        })
      })
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({ error: res.statusText }))
        throw new Error(errorData.error || res.statusText)
      }
      const data = await res.json()
      setObjects(data.Contents || [])
      setFolders(data.CommonPrefixes || [])
      setBrowsePage(targetPage)

      const hasMore = Boolean(data.IsTruncated && data.NextContinuationToken)
      setListIsTruncated(hasMore)
      setListNextToken(hasMore ? data.NextContinuationToken : null)
      if (targetPage === 1) {
        setBrowsePageTokens(hasMore ? [null, data.NextContinuationToken] : [null])
      } else if (hasMore) {
        setBrowsePageTokens((prev) => {
          const copy = prev.slice(0, targetPage)
          copy[targetPage] = data.NextContinuationToken
          return copy
        })
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      if (msg.includes("Access Denied") || msg.includes("AccessDenied")) {
        toast.warning("Cannot list objects. You might have Write-Only permissions.")
        setObjects([])
        setFolders([])
        setListIsTruncated(false)
        setListNextToken(null)
        return
      }

      toast.error("Failed to list objects: " + msg)
      if (
        msg.includes("InvalidAccessKeyId") ||
        msg.includes("Missing S3 configuration") ||
        msg.includes("No such key")
      ) {
        setIsConfigOpen(true)
      }
    } finally {
      setIsLoading(false)
    }
  }, [config, bucketName, prefix])

  useEffect(() => {
    if (config) {
      fetchObjects(null, 1)
    }
  }, [config, fetchObjects])

  const handleDownload = async (
    key: string,
    etag?: string | null,
    indexed?: boolean,
    downloadRef?: string
  ) => {
    try {
      const res = await fetch("/api/s3", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "download-ticket",
          config,
          params: {
            bucket: bucketName,
            key,
            etag: etag || undefined,
            indexed: Boolean(indexed),
            downloadRef: downloadRef || undefined,
          }
        })
      })
      const data = await res.json().catch(() => ({ error: res.statusText }))
      if (!res.ok) throw new Error(data.error || res.statusText)

      const link = document.createElement("a")
      link.href = data.url
      link.rel = "noreferrer"
      link.download = getFilename(key) || "download"
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      toast.error("Failed to start download: " + msg)
    }
  }

  const handleCopyKey = async (key: string) => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(key)
        toast.success("Object key copied to clipboard")
        return
      }
    } catch {
      // fallback below
    }
    const textArea = document.createElement("textarea")
    textArea.value = key
    textArea.style.position = "fixed"
    textArea.style.left = "-9999px"
    document.body.appendChild(textArea)
    textArea.select()
    try {
      document.execCommand("copy")
      toast.success("Object key copied to clipboard")
    } catch {
      toast.error("Failed to copy key")
    }
    document.body.removeChild(textArea)
  }

  const handleLocateFolder = (key: string) => {
    const parent = getParentPrefix(key)
    search.clearSearch()
    setPrefix(parent)
  }

  const handleDelete = async (key: string) => {
    if (!confirm(`Delete ${key}?`)) return
    try {
      const res = await fetch("/api/s3", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete",
          config,
          params: { bucket: bucketName, key }
        })
      })
      if (!res.ok) throw new Error((await res.json()).error)
      toast.success("Object deleted")
      fetchObjects(null, 1)
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      toast.error("Failed to delete object: " + msg)
    }
  }

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return

    toast.dismiss()
    setUploading(true)
    setUploadProgress(0)
    setUploadSpeed(0)

    try {
      const key = prefix + file.name
      const res = await fetch("/api/s3", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "presign-put",
          config,
          params: {
            bucket: bucketName,
            key,
            contentType: file.type || "application/octet-stream"
          }
        })
      })
      if (!res.ok) throw new Error((await res.json()).error)
      const { url } = await res.json()

      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open("PUT", url)
        xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream")

        let lastLoaded = 0
        let lastTime = Date.now()

        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            const percentComplete = (event.loaded / event.total) * 100
            setUploadProgress(percentComplete)

            const now = Date.now()
            const diffTime = now - lastTime
            if (diffTime > 500) {
              const diffLoaded = event.loaded - lastLoaded
              const speed = (diffLoaded / diffTime) * 1000
              setUploadSpeed(speed)
              lastLoaded = event.loaded
              lastTime = now
            }
          }
        }

        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve()
          } else {
            let errorMessage = `Upload failed with status ${xhr.status}`
            if (xhr.responseText) {
              try {
                const parser = new DOMParser()
                const xmlDoc = parser.parseFromString(xhr.responseText, "text/xml")
                const message = xmlDoc.getElementsByTagName("Message")[0]?.textContent
                const code = xmlDoc.getElementsByTagName("Code")[0]?.textContent

                if (message) {
                  errorMessage = message
                  if (code) errorMessage = `${code}: ${errorMessage}`
                } else if (xhr.responseText.length < 500) {
                  errorMessage = xhr.responseText
                }
              } catch {
                if (xhr.responseText.length < 500) {
                  errorMessage = xhr.responseText
                }
              }
            }
            reject(new Error(errorMessage))
          }
        }

        xhr.onerror = () => reject(new Error("Network error during upload. This is likely due to missing CORS configuration or an unreachable S3 endpoint."))
        xhr.send(file)
      })

      fetch("/api/s3", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "search-index-mark-dirty",
          config,
          params: { bucket: bucketName, key },
        }),
      }).catch(() => {})

      toast.success("File uploaded")
      fetchObjects(null, 1)
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      if (msg.includes("Network error") || msg.includes("CORS")) {
        toast.error(
          <div className="flex flex-col gap-2">
            <span className="font-semibold">Upload Failed: Network Error</span>
            <span className="text-xs">
              The browser blocked the request. This usually means:
              <ul className="list-disc list-inside mt-1">
                <li>CORS is not configured on the bucket.</li>
                <li>The S3 endpoint is unreachable from your browser.</li>
                <li>You are using HTTPS but the S3 endpoint is HTTP (Mixed Content).</li>
              </ul>
            </span>
            <Button
              size="sm"
              variant="outline"
              className="w-full bg-destructive/10 hover:bg-destructive/20 border-destructive/50 mt-1"
              onClick={async () => {
                try {
                  const origin = window.location.origin
                  const targetBucket = bucketInfo?.globalAliases?.[0] || bucketInfo?.id || bucketName
                  await configureCors.mutateAsync({
                    bucket: targetBucket,
                    config,
                    origins: [origin, "*"]
                  })
                  toast.success("CORS configured! Please try uploading again.")
                } catch (e: unknown) {
                  const corsErr = e instanceof Error ? e.message : String(e)
                  toast.error("Failed to configure CORS: " + corsErr)
                }
              }}
            >
              Fix CORS & Enable Uploads
            </Button>
          </div>,
          { duration: 10000 }
        )
      } else {
        toast.error("Upload failed: " + msg)
      }

      if (msg.includes("Missing S3 configuration")) {
        setIsConfigOpen(true)
      }
    } finally {
      setUploading(false)
      setUploadProgress(0)
      setUploadSpeed(0)
      e.target.value = ""
    }
  }

  const navigateToFolder = (folderPrefix: string) => {
    setPrefix(folderPrefix)
  }

  const navigateUp = () => {
    if (!prefix) return
    const parts = prefix.split("/").filter(Boolean)
    parts.pop()
    setPrefix(parts.length ? parts.join("/") + "/" : "")
  }

  const handleLogout = () => {
    if (bucketInfo) {
      localStorage.removeItem(`garage_s3_config_${bucketInfo.id}`)
    }
    setConfig(null)
    setIsConfigOpen(true)
    toast.success("Logged out")
  }

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    search.submitSearch()
  }

  const breadcrumbs = prefix.split("/").filter(Boolean)
  const totalBucketObjects = typeof bucketInfo?.objects === "number" && bucketInfo.objects > 0 ? bucketInfo.objects : null
  const scanPercent =
    totalBucketObjects && typeof search.scannedObjects === "number" && search.submittedScope === "bucket"
      ? Math.min(100, (search.scannedObjects / totalBucketObjects) * 100)
      : null

  const renderIndexBadge = () => {
    const idx = search.indexStatus
    if (!idx || !idx.enabled || idx.state === "disabled") {
      return (
        <Badge variant="secondary" className="font-normal">
          Live Scan
        </Badge>
      )
    }

    if (idx.state === "ready" || idx.state === "refreshing") {
      return (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="outline" className="gap-1 font-normal border-green-500/40 text-green-700 dark:text-green-300">
            <Database className="h-3 w-3" />
            {idx.indexedObjects.toLocaleString()} indexed
            {idx.state === "refreshing" ? " (refreshing...)" : ""}
          </Badge>
          {idx.updatedAt && (
            <span>Last indexed: {format(new Date(idx.updatedAt), "yyyy-MM-dd HH:mm")}</span>
          )}
        </div>
      )
    }

    if (idx.state === "building") {
      return (
        <Badge variant="outline" className="gap-1 font-normal">
          <Loader2 className="h-3 w-3 animate-spin" />
          Building index (using Live Scan)
        </Badge>
      )
    }

    if (idx.state === "stale") {
      return (
        <Badge variant="outline" className="gap-1 font-normal border-amber-500/40 text-amber-700 dark:text-amber-300">
          Index stale (using Live Scan)
        </Badge>
      )
    }

    return (
      <Badge variant="destructive" className="font-normal">
        Index error (using Live Scan)
      </Badge>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-4">
          <h1 className="text-3xl font-bold tracking-tight">Browser: {bucketName}</h1>
          <Breadcrumb>
            <BreadcrumbList>
              <BreadcrumbItem>
                <Button variant="ghost" size="sm" className="p-1 h-auto" onClick={() => setPrefix("")}>
                  <Home className="h-4 w-4" />
                </Button>
              </BreadcrumbItem>
              {breadcrumbs.map((part, index) => {
                const path = breadcrumbs.slice(0, index + 1).join("/") + "/"
                return (
                  <div key={path} className="flex items-center">
                    <BreadcrumbSeparator />
                    <BreadcrumbItem>
                      <Button variant="ghost" size="sm" className="p-1 h-auto" onClick={() => setPrefix(path)}>
                        {part}
                      </Button>
                    </BreadcrumbItem>
                  </div>
                )
              })}
            </BreadcrumbList>
          </Breadcrumb>
        </div>
        <div className="flex gap-2">
          {mode === "ADMIN" && config && (
            <>
              <ShareDialog bucketName={bucketName} config={config} />
              <ShareManager bucketName={bucketName} config={config} />
            </>
          )}
          {mode !== "S3" && (
            <>
              <Button variant="outline" onClick={handleLogout} title="Logout">
                <LogOut className="w-4 h-4" />
              </Button>
              <Button variant="outline" onClick={() => setIsConfigOpen(true)}>
                <Settings className="w-4 h-4 mr-2" /> Connection
              </Button>
            </>
          )}
          {mode === "S3" && permissions.owner && (
            <Button variant="outline" asChild>
              <Link href={`/buckets/${bucketName}/settings`}>
                <Settings className="w-4 h-4 mr-2" /> Settings
              </Link>
            </Button>
          )}
          <Button variant="outline" size="icon" onClick={() => fetchObjects(null, 1)} title="Refresh">
            <RotateCw className={`w-4 h-4 ${isLoading ? "animate-spin" : ""}`} />
          </Button>
          <div className="relative">
            <input
              type="file"
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              onChange={handleUpload}
              disabled={uploading}
            />
            <Button disabled={uploading}>
              <Upload className="w-4 h-4 mr-2" /> {uploading ? "Uploading..." : "Upload"}
            </Button>
          </div>
        </div>
      </div>

      {config && (
        <div className="flex flex-wrap items-center justify-between gap-4 text-sm text-muted-foreground bg-muted/30 p-2 px-3 rounded border">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <span className="font-medium">Connected as:</span>
              <code className="bg-muted px-1 rounded">
                {allKeys?.find(k => k.id === config.accessKeyId)?.name
                  ? `${allKeys.find(k => k.id === config.accessKeyId)?.name} (${config.accessKeyId})`
                  : config.accessKeyId}
              </code>
            </div>
            <div className="flex items-center gap-2">
              <span className="font-medium">Endpoint:</span>
              <span>{config.endpoint || "Default"}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="font-medium">Permissions:</span>
              <div className="flex gap-1">
                {permissions.read && <span className="bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-100 text-xs px-1.5 py-0.5 rounded">Read</span>}
                {permissions.write && <span className="bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-100 text-xs px-1.5 py-0.5 rounded">Write</span>}
                {permissions.owner && <span className="bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-100 text-xs px-1.5 py-0.5 rounded">Owner</span>}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {renderIndexBadge()}
            {mode === "ADMIN" && adminToken && search.indexStatus?.enabled && search.indexStatus.state !== "disabled" && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={search.triggerIndexRefresh}
                disabled={search.isRefreshingIndex}
                title="Request background index rebuild"
              >
                <RefreshCw className={`h-3 w-3 mr-1 ${search.isRefreshingIndex ? "animate-spin" : ""}`} />
                Rebuild Index
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Recursive Object Search Bar */}
      {config && permissions.read && (
        <Card>
          <CardContent className="p-3 space-y-3">
            <form onSubmit={handleSearchSubmit} className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder="Search filenames recursively (e.g. report, .pdf)..."
                  value={search.queryInput}
                  onChange={(e) => search.setQueryInput(e.target.value)}
                  className="pl-9 pr-8"
                />
                {(search.queryInput || search.isSearchActive) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="absolute right-1 top-1 h-7 w-7"
                    onClick={search.clearSearch}
                    title="Clear search"
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>

              <Select
                value={search.scope}
                onValueChange={(val) => {
                  const nextScope = val as SearchScopeOption
                  search.setScope(nextScope)
                  if (search.isSearchActive) {
                    search.submitSearch(search.submittedQuery, { scope: nextScope })
                  }
                }}
              >
                <SelectTrigger className="w-[165px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="bucket">Entire Bucket</SelectItem>
                  <SelectItem value="prefix" disabled={!prefix}>
                    Current Folder
                  </SelectItem>
                </SelectContent>
              </Select>

              <Select
                value={search.mode}
                onValueChange={(val) => {
                  const nextMode = val as SearchModeOption
                  search.setMode(nextMode)
                  if (search.isSearchActive) {
                    search.submitSearch(search.submittedQuery, { mode: nextMode })
                  }
                }}
              >
                <SelectTrigger className="w-[140px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">Auto Mode</SelectItem>
                  <SelectItem
                    value="index"
                    disabled={
                      !search.indexStatus?.enabled ||
                      search.indexStatus.stale ||
                      (search.indexStatus.state !== "ready" && search.indexStatus.state !== "refreshing")
                    }
                  >
                    Index Search
                  </SelectItem>
                  <SelectItem value="scan">Live Scan</SelectItem>
                </SelectContent>
              </Select>

              {search.isSearching ? (
                <Button type="button" variant="destructive" onClick={search.cancelInFlight}>
                  <Square className="h-3.5 w-3.5 mr-2 fill-current" />
                  Cancel
                </Button>
              ) : (
                <Button type="submit" disabled={!search.queryInput}>
                  <Search className="h-4 w-4 mr-2" />
                  Search
                </Button>
              )}
            </form>

            {/* Live auto-continuing scan progress bar */}
            {search.isSearching && (
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span className="flex items-center gap-1.5">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Scanning for <code>{search.submittedQuery}</code>...{" "}
                    {typeof search.scannedObjects === "number" && (
                      <>
                        {search.scannedObjects.toLocaleString()}
                        {totalBucketObjects && search.submittedScope === "bucket"
                          ? ` / ${totalBucketObjects.toLocaleString()}`
                          : ""}{" "}
                        objects scanned
                      </>
                    )}
                    {" · "}
                    {search.items.length} matches on page {search.currentPage}
                  </span>
                  {scanPercent !== null && <span>{scanPercent.toFixed(1)}%</span>}
                </div>
                <div className="h-1.5 bg-secondary rounded-full overflow-hidden">
                  <div
                    className={`h-full bg-primary transition-all duration-300 ${scanPercent === null ? "w-full animate-pulse" : ""}`}
                    style={scanPercent !== null ? { width: `${scanPercent}%` } : undefined}
                  />
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {uploading && (
        <Card className="mb-4">
          <CardContent className="pt-6">
            <div className="space-y-2">
              <div className="flex justify-between text-sm">
                <span>{uploadProgress === 100 ? "Completing..." : "Uploading..."}</span>
                <span>{uploadProgress.toFixed(1)}% {uploadProgress < 100 && `(${formatBytes(uploadSpeed)}/s)`}</span>
              </div>
              <div className="h-2 bg-secondary rounded-full overflow-hidden">
                <div
                  className={`h-full bg-primary transition-all duration-300 ease-out ${uploadProgress === 100 ? "animate-pulse" : ""}`}
                  style={{ width: `${uploadProgress}%` }}
                />
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Search Results View (true page-by-page pagination) */}
      {search.isSearchActive ? (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b bg-muted/20">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-semibold">
                Page {search.currentPage} ({search.items.length} items)
              </span>
              <span className="text-muted-foreground">
                for <code className="bg-muted px-1 rounded">{search.submittedQuery}</code>
                {search.submittedScope === "prefix" && search.submittedPrefix
                  ? ` in ${search.submittedPrefix}`
                  : " in entire bucket"}
              </span>
              {search.activeMode && (
                <Badge variant="outline" className="text-xs font-normal">
                  {search.activeMode === "index" ? "SQLite Index" : "Live Scan"}
                </Badge>
              )}
              {typeof search.scannedObjects === "number" && (
                <span className="text-xs text-muted-foreground">
                  ({search.scannedObjects.toLocaleString()} objects scanned)
                </span>
              )}
              {search.wasCancelled && (
                <Badge variant="secondary" className="text-xs font-normal">
                  Cancelled
                </Badge>
              )}
            </div>
            <div className="flex items-center gap-2">
              {search.activeMode === "index" && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => search.submitSearch(search.submittedQuery, { mode: "scan" })}
                  disabled={search.isSearching}
                >
                  Run Live Scan
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={search.clearSearch}>
                Exit Search
              </Button>
            </div>
          </div>

          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[44px]"></TableHead>
                  <TableHead>Filename & Path</TableHead>
                  <TableHead>Size</TableHead>
                  <TableHead>Last Modified</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {search.items.map((obj) => (
                  <TableRow key={obj.Key}>
                    <TableCell><File className="h-4 w-4 text-gray-500" /></TableCell>
                    <TableCell>
                      <div className="font-medium">{getFilename(obj.Key)}</div>
                      <div className="text-xs text-muted-foreground font-mono break-all">{obj.Key}</div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{formatBytes(obj.Size)}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      {obj.LastModified ? format(new Date(obj.LastModified), "yyyy-MM-dd HH:mm:ss") : "-"}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() =>
                            handleDownload(
                              obj.Key,
                              obj.ETag,
                              search.activeMode === "index",
                              obj.downloadRef
                            )
                          }
                          title="Download file"
                        >
                          <Download className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => setTaggingObjectKey(obj.Key)}
                          title="Object tags (Garage v3.0+)"
                        >
                          <Tag className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => handleCopyKey(obj.Key)}
                          title="Copy full object key"
                        >
                          <Copy className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => handleLocateFolder(obj.Key)}
                          title="Open containing folder"
                        >
                          <FolderOpen className="h-4 w-4" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}

                {!search.isSearching && search.items.length === 0 && search.complete && (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center h-24 text-muted-foreground">
                      <div className="space-y-2">
                        <div>No matching files found.</div>
                        {search.activeMode === "index" && (
                          <div className="text-xs">
                            Recently uploaded files may not be indexed yet.{" "}
                            <button
                              type="button"
                              className="underline text-primary"
                              onClick={() => search.submitSearch(search.submittedQuery, { mode: "scan" })}
                            >
                              Try Live Scan
                            </button>
                          </div>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                )}

                {!search.isSearching && search.items.length === 0 && !search.complete && (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center h-24 text-muted-foreground">
                      Search paused after scanning {(search.scannedObjects ?? 0).toLocaleString()} objects. Click &ldquo;Next Page&rdquo; to continue scanning.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>

            {(search.hasPrevPage || search.hasNextPage) && (
              <div className="flex items-center justify-between px-4 py-3 border-t">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={search.goToPrevPage}
                  disabled={!search.hasPrevPage || search.isSearching}
                >
                  <ChevronLeft className="h-4 w-4 mr-1" />
                  Previous Page
                </Button>
                <span className="text-xs text-muted-foreground">Page {search.currentPage}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={search.goToNextPage}
                  disabled={!search.hasNextPage || search.isSearching}
                >
                  {search.items.length === 0 ? "Continue Searching" : "Next Page"}
                  <ChevronRight className="h-4 w-4 ml-1" />
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      ) : (
        /* Normal Directory Browser View (page-by-page pagination) */
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[50px]"></TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Size</TableHead>
                  <TableHead>Last Modified</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {prefix && browsePage === 1 && (
                  <TableRow className="cursor-pointer hover:bg-muted/50" onClick={navigateUp}>
                    <TableCell><Folder className="h-4 w-4 text-muted-foreground" /></TableCell>
                    <TableCell colSpan={4}>..</TableCell>
                  </TableRow>
                )}

                {folders.map((folder) => (
                  <TableRow key={folder.Prefix} className="cursor-pointer hover:bg-muted/50" onClick={() => navigateToFolder(folder.Prefix)}>
                    <TableCell><Folder className="h-4 w-4 text-blue-500" /></TableCell>
                    <TableCell className="font-medium">{folder.Prefix.split("/").filter(Boolean).pop()}/</TableCell>
                    <TableCell>-</TableCell>
                    <TableCell>-</TableCell>
                    <TableCell className="text-right"></TableCell>
                  </TableRow>
                ))}

                {objects.map((obj) => (
                  <TableRow key={obj.Key}>
                    <TableCell><File className="h-4 w-4 text-gray-500" /></TableCell>
                    <TableCell>{obj.Key.split("/").pop()}</TableCell>
                    <TableCell>{formatBytes(obj.Size)}</TableCell>
                    <TableCell>{obj.LastModified ? format(new Date(obj.LastModified), "yyyy-MM-dd HH:mm:ss") : "-"}</TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-2">
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => handleDownload(obj.Key, obj.ETag, false)}
                          title="Download file"
                        >
                          <Download className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => setTaggingObjectKey(obj.Key)}
                          title="Object tags (Garage v3.0+)"
                        >
                          <Tag className="h-4 w-4" />
                        </Button>
                        {permissions.write && (
                          <Button variant="ghost" size="icon" onClick={() => handleDelete(obj.Key)} className="text-destructive hover:text-destructive" title="Delete file">
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}

                {!isLoading && objects.length === 0 && folders.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center h-24 text-muted-foreground">
                      No objects found.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>

            {(browsePage > 1 || (listIsTruncated && listNextToken)) && (
              <div className="flex items-center justify-between px-4 py-3 border-t">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const prevPage = browsePage - 1
                    fetchObjects(browsePageTokens[prevPage - 1] ?? null, prevPage)
                  }}
                  disabled={browsePage <= 1 || isLoading}
                >
                  <ChevronLeft className="h-4 w-4 mr-1" />
                  Previous Page
                </Button>
                <span className="text-xs text-muted-foreground">Page {browsePage}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => listNextToken && fetchObjects(listNextToken, browsePage + 1)}
                  disabled={!listIsTruncated || !listNextToken || isLoading}
                >
                  Next Page
                  <ChevronRight className="h-4 w-4 ml-1" />
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <S3ConfigDialog
        open={isConfigOpen}
        onOpenChange={setIsConfigOpen}
        onConfigSave={setConfig}
        bucketId={bucketInfo?.id}
      />

      <S3ObjectTagsDialog
        open={taggingObjectKey !== null}
        onOpenChange={(open) => {
          if (!open) setTaggingObjectKey(null)
        }}
        bucketName={bucketName}
        objectKey={taggingObjectKey}
        config={config}
        canWrite={permissions.write}
      />
    </div>
  )
}
