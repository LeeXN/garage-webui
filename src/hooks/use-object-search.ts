"use client"

import { useState, useEffect, useCallback, useRef } from "react"
import { toast } from "sonner"

export interface SearchResultItem {
  Key: string
  Size: number
  LastModified: string | null
  ETag: string | null
}

export interface SearchIndexInfo {
  enabled: boolean
  state: "disabled" | "building" | "ready" | "refreshing" | "stale" | "failed"
  indexedObjects: number
  updatedAt: string | null
  dirty: boolean
  stale: boolean
}

export type SearchScopeOption = "bucket" | "prefix"
export type SearchModeOption = "auto" | "index" | "scan"

interface UseObjectSearchParams {
  bucketName: string
  currentPrefix: string
  config: {
    accessKeyId: string
    secretAccessKey: string
    endpoint?: string
    region?: string
  } | null
  adminToken?: string | null
}

export function useObjectSearch({
  bucketName,
  currentPrefix,
  config,
  adminToken,
}: UseObjectSearchParams) {
  const [queryInput, setQueryInput] = useState("")
  const [submittedQuery, setSubmittedQuery] = useState("")
  const [scope, setScope] = useState<SearchScopeOption>("bucket")
  const [mode, setMode] = useState<SearchModeOption>("auto")

  const [items, setItems] = useState<SearchResultItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [complete, setComplete] = useState(true)
  const [activeMode, setActiveMode] = useState<"index" | "scan" | null>(null)
  const [scannedObjects, setScannedObjects] = useState<number | null>(null)
  const [isSearching, setIsSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)

  const [indexStatus, setIndexStatus] = useState<SearchIndexInfo | null>(null)
  const [isRefreshingIndex, setIsRefreshingIndex] = useState(false)

  const abortRef = useRef<AbortController | null>(null)
  const configKey = config ? `${config.accessKeyId}:${config.endpoint || ""}` : ""

  const isSearchActive = submittedQuery.length > 0

  const cancelInFlight = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }
  }, [])

  const clearSearch = useCallback(() => {
    cancelInFlight()
    setQueryInput("")
    setSubmittedQuery("")
    setItems([])
    setNextCursor(null)
    setComplete(true)
    setActiveMode(null)
    setScannedObjects(null)
    setSearchError(null)
    setIsSearching(false)
  }, [cancelInFlight])

  // Clear search results whenever bucket or S3 credentials change
  useEffect(() => {
    clearSearch()
  }, [bucketName, configKey, clearSearch])

  // Cancel in-flight requests on unmount
  useEffect(() => {
    return () => cancelInFlight()
  }, [cancelInFlight])

  // Fetch & poll index status
  const fetchIndexStatus = useCallback(async () => {
    if (!config || !bucketName) return
    try {
      const res = await fetch("/api/s3", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "search-index-status",
          config,
          params: { bucket: bucketName },
        }),
      })
      if (res.ok) {
        const data = (await res.json()) as SearchIndexInfo
        setIndexStatus(data)
      }
    } catch {
      // Non-fatal; keep existing status
    }
  }, [config, bucketName])

  useEffect(() => {
    if (!config || !bucketName) {
      setIndexStatus(null)
      return
    }
    fetchIndexStatus()
  }, [config, bucketName, fetchIndexStatus])

  useEffect(() => {
    if (!indexStatus) return
    if (
      indexStatus.state === "building" ||
      indexStatus.state === "refreshing" ||
      indexStatus.dirty
    ) {
      const timer = setInterval(fetchIndexStatus, 10_000)
      return () => clearInterval(timer)
    }
  }, [indexStatus, fetchIndexStatus])

  const executeSearch = useCallback(
    async (opts: {
      query: string
      scopeOverride?: SearchScopeOption
      modeOverride?: SearchModeOption
      cursor?: string | null
      append?: boolean
    }) => {
      if (!config || !bucketName) return
      const trimmed = opts.query
      if (!trimmed) {
        clearSearch()
        return
      }

      cancelInFlight()
      const controller = new AbortController()
      abortRef.current = controller

      const effectiveScope = opts.scopeOverride ?? scope
      const effectiveMode = opts.modeOverride ?? mode
      const effectivePrefix = effectiveScope === "prefix" ? currentPrefix : ""

      setIsSearching(true)
      setSearchError(null)
      if (!opts.append) {
        setSubmittedQuery(trimmed)
        setItems([])
        setNextCursor(null)
        setComplete(false)
        setScannedObjects(null)
      }

      try {
        const res = await fetch("/api/s3", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            action: "search",
            config,
            params: {
              bucket: bucketName,
              prefix: effectivePrefix,
              query: trimmed,
              limit: 100,
              mode: effectiveMode,
              cursor: opts.cursor || null,
            },
          }),
        })

        const data = await res.json().catch(() => ({ error: res.statusText }))
        if (!res.ok) {
          throw new Error(data.error || res.statusText)
        }

        setItems((prev) => (opts.append ? [...prev, ...(data.items || [])] : data.items || []))
        setNextCursor(data.nextCursor || null)
        setComplete(Boolean(data.complete))
        setActiveMode(data.mode || null)
        setScannedObjects(typeof data.scannedObjects === "number" ? data.scannedObjects : null)
        if (data.index) {
          setIndexStatus(data.index)
        }
      } catch (err: unknown) {
        const e = err as { name?: string; message?: string }
        if (e?.name === "AbortError") {
          return
        }
        const msg = e?.message || "Search failed"
        setSearchError(msg)
        toast.error(`Search failed: ${msg}`)
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null
          setIsSearching(false)
        }
      }
    },
    [config, bucketName, scope, mode, currentPrefix, cancelInFlight, clearSearch]
  )

  const submitSearch = useCallback(
    (overrideQuery?: string, overrides?: { scope?: SearchScopeOption; mode?: SearchModeOption }) => {
      const q = overrideQuery !== undefined ? overrideQuery : queryInput
      if (overrides?.scope) setScope(overrides.scope)
      if (overrides?.mode) setMode(overrides.mode)
      return executeSearch({
        query: q,
        scopeOverride: overrides?.scope,
        modeOverride: overrides?.mode,
        cursor: null,
        append: false,
      })
    },
    [queryInput, executeSearch]
  )

  const loadMore = useCallback(() => {
    if (!nextCursor || isSearching || !submittedQuery) return
    return executeSearch({
      query: submittedQuery,
      cursor: nextCursor,
      append: true,
    })
  }, [nextCursor, isSearching, submittedQuery, executeSearch])

  const triggerIndexRefresh = useCallback(async () => {
    if (!config || !bucketName || !adminToken) return
    setIsRefreshingIndex(true)
    try {
      const res = await fetch("/api/s3", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          action: "search-index-refresh",
          config,
          params: { bucket: bucketName },
        }),
      })
      const data = await res.json().catch(() => ({ error: res.statusText }))
      if (!res.ok) {
        throw new Error(data.error || res.statusText)
      }
      if (data.status) {
        setIndexStatus(data.status)
      }
      toast.success("Index rebuild requested; background worker will refresh shortly.")
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to request index refresh"
      toast.error(msg)
    } finally {
      setIsRefreshingIndex(false)
    }
  }, [config, bucketName, adminToken])

  return {
    queryInput,
    setQueryInput,
    submittedQuery,
    scope,
    setScope,
    mode,
    setMode,
    items,
    nextCursor,
    complete,
    activeMode,
    scannedObjects,
    isSearching,
    searchError,
    isSearchActive,
    indexStatus,
    isRefreshingIndex,
    submitSearch,
    loadMore,
    clearSearch,
    cancelInFlight,
    fetchIndexStatus,
    triggerIndexRefresh,
  }
}
