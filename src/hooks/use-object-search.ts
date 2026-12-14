"use client"

import { useState, useEffect, useCallback, useRef } from "react"
import { toast } from "sonner"

export interface SearchResultItem {
  Key: string
  Size: number
  LastModified: string | null
  ETag: string | null
  downloadRef?: string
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

const PAGE_SIZE = 100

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
  const [submittedPrefix, setSubmittedPrefix] = useState("")
  const [submittedScope, setSubmittedScope] = useState<SearchScopeOption>("bucket")
  const [scope, setScope] = useState<SearchScopeOption>("bucket")
  const [mode, setMode] = useState<SearchModeOption>("auto")

  const [items, setItems] = useState<SearchResultItem[]>([])
  const [pageCursors, setPageCursors] = useState<(string | null)[]>([null])
  const [currentPage, setCurrentPage] = useState(1)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [complete, setComplete] = useState(true)
  const [activeMode, setActiveMode] = useState<"index" | "scan" | null>(null)
  const [scannedObjects, setScannedObjects] = useState<number | null>(null)
  const [isSearching, setIsSearching] = useState(false)
  const [wasCancelled, setWasCancelled] = useState(false)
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
      setWasCancelled(true)
      setIsSearching(false)
    }
  }, [])

  const clearSearch = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }
    setQueryInput("")
    setSubmittedQuery("")
    setSubmittedPrefix("")
    setItems([])
    setPageCursors([null])
    setCurrentPage(1)
    setNextCursor(null)
    setComplete(true)
    setActiveMode(null)
    setScannedObjects(null)
    setSearchError(null)
    setWasCancelled(false)
    setIsSearching(false)
  }, [])

  // Clear search results whenever bucket or S3 credentials change
  useEffect(() => {
    clearSearch()
  }, [bucketName, configKey, clearSearch])

  // Clear prefix-scoped search results when user navigates to a different folder
  useEffect(() => {
    if (isSearchActive && submittedScope === "prefix" && currentPrefix !== submittedPrefix) {
      clearSearch()
    }
  }, [currentPrefix, isSearchActive, submittedScope, submittedPrefix, clearSearch])

  // Cancel in-flight requests on unmount
  useEffect(() => {
    return () => {
      if (abortRef.current) {
        abortRef.current.abort()
        abortRef.current = null
      }
    }
  }, [])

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
      // Non-fatal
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

  /**
   * Fetches one logical page (up to PAGE_SIZE items).
   * In Live Scan (or short-query bounded index scan), automatically continues
   * across server scan budgets until the page fills, the scan completes, or the
   * user clicks Cancel — avoiding manual repetitive clicking on million-object buckets.
   */
  const fetchSearchPage = useCallback(
    async (opts: {
      query: string
      prefix: string
      scopeUsed: SearchScopeOption
      modeUsed: SearchModeOption
      startCursor: string | null
      targetPage: number
      resetHistory?: boolean
    }) => {
      if (!config || !bucketName) return
      if (!opts.query) {
        clearSearch()
        return
      }

      if (abortRef.current) {
        abortRef.current.abort()
      }
      const controller = new AbortController()
      abortRef.current = controller

      setIsSearching(true)
      setWasCancelled(false)
      setSearchError(null)
      setSubmittedQuery(opts.query)
      setSubmittedPrefix(opts.prefix)
      setSubmittedScope(opts.scopeUsed)
      setCurrentPage(opts.targetPage)
      setItems([])
      setNextCursor(null)
      setComplete(false)

      if (opts.resetHistory) {
        setPageCursors([null])
        setScannedObjects(null)
      }

      const collected: SearchResultItem[] = []
      let batchCursor: string | null = opts.startCursor
      let isDone = false
      let lastNextCursor: string | null = null
      let capturedFirstPageCursor: string | null = null

      const isStaleRequest = () =>
        controller.signal.aborted || abortRef.current !== controller

      const syncPageCursors = () => {
        setPageCursors((prev) => {
          const copy = opts.resetHistory
            ? [capturedFirstPageCursor]
            : prev.slice(0, opts.targetPage)
          if (!opts.resetHistory && opts.targetPage === 1 && capturedFirstPageCursor && !copy[0]) {
            copy[0] = capturedFirstPageCursor
          }
          if (!isDone && lastNextCursor) {
            copy[opts.targetPage] = lastNextCursor
          }
          return copy
        })
      }

      try {
        while (collected.length < PAGE_SIZE) {
          if (isStaleRequest()) {
            return
          }

          const remaining = PAGE_SIZE - collected.length
          const res = await fetch("/api/s3", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
              action: "search",
              config,
              params: {
                bucket: bucketName,
                prefix: opts.prefix,
                query: opts.query,
                limit: remaining,
                mode: opts.modeUsed,
                cursor: batchCursor,
              },
            }),
          })

          const data = await res.json().catch(() => ({ error: res.statusText }))
          if (isStaleRequest()) {
            return
          }
          if (!res.ok) {
            throw new Error(data.error || res.statusText)
          }

          if (!capturedFirstPageCursor && typeof data.firstPageCursor === "string") {
            capturedFirstPageCursor = data.firstPageCursor
          }

          const batchItems: SearchResultItem[] = data.items || []
          if (batchItems.length > 0) {
            collected.push(...batchItems)
            setItems([...collected])
          }

          setActiveMode(data.mode || null)
          if (typeof data.scannedObjects === "number") {
            setScannedObjects(data.scannedObjects)
          }
          if (data.index) {
            setIndexStatus(data.index)
          }

          isDone = Boolean(data.complete)
          lastNextCursor = data.nextCursor || null
          setComplete(isDone)
          setNextCursor(lastNextCursor)

          // Update pagination history after EVERY completed batch so cancelling mid-scan
          // or hitting a later batch error never drops firstPageCursor or next page start cursor.
          syncPageCursors()

          if (isDone || !lastNextCursor) {
            break
          }

          batchCursor = lastNextCursor
        }
      } catch (err: unknown) {
        const e = err as { name?: string; message?: string }
        if (e?.name === "AbortError") {
          if (abortRef.current === controller) {
            setWasCancelled(true)
          }
          return
        }
        if (isStaleRequest()) {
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
    [config, bucketName, clearSearch]
  )

  const submitSearch = useCallback(
    (overrideQuery?: string, overrides?: { scope?: SearchScopeOption; mode?: SearchModeOption }) => {
      const q = overrideQuery !== undefined ? overrideQuery : queryInput
      const effectiveScope = overrides?.scope ?? scope
      const effectiveMode = overrides?.mode ?? mode
      if (overrides?.scope) setScope(overrides.scope)
      if (overrides?.mode) setMode(overrides.mode)

      const effectivePrefix = effectiveScope === "prefix" ? currentPrefix : ""
      return fetchSearchPage({
        query: q,
        prefix: effectivePrefix,
        scopeUsed: effectiveScope,
        modeUsed: effectiveMode,
        startCursor: null,
        targetPage: 1,
        resetHistory: true,
      })
    },
    [queryInput, scope, mode, currentPrefix, fetchSearchPage]
  )

  const goToNextPage = useCallback(() => {
    if (!nextCursor || isSearching || !submittedQuery) return
    return fetchSearchPage({
      query: submittedQuery,
      prefix: submittedPrefix,
      scopeUsed: submittedScope,
      modeUsed: mode,
      startCursor: nextCursor,
      targetPage: currentPage + 1,
      resetHistory: false,
    })
  }, [nextCursor, isSearching, submittedQuery, submittedPrefix, submittedScope, mode, currentPage, fetchSearchPage])

  const goToPrevPage = useCallback(() => {
    if (currentPage <= 1 || isSearching || !submittedQuery) return
    const target = currentPage - 1
    const startCursor = pageCursors[target - 1] ?? null
    return fetchSearchPage({
      query: submittedQuery,
      prefix: submittedPrefix,
      scopeUsed: submittedScope,
      modeUsed: mode,
      startCursor,
      targetPage: target,
      resetHistory: false,
    })
  }, [currentPage, isSearching, submittedQuery, submittedPrefix, submittedScope, mode, pageCursors, fetchSearchPage])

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
    submittedPrefix,
    submittedScope,
    scope,
    setScope,
    mode,
    setMode,
    items,
    currentPage,
    hasPrevPage: currentPage > 1,
    hasNextPage: !complete && Boolean(nextCursor),
    nextCursor,
    complete,
    activeMode,
    scannedObjects,
    isSearching,
    wasCancelled,
    searchError,
    isSearchActive,
    indexStatus,
    isRefreshingIndex,
    submitSearch,
    goToNextPage,
    goToPrevPage,
    clearSearch,
    cancelInFlight,
    fetchIndexStatus,
    triggerIndexRefresh,
  }
}
