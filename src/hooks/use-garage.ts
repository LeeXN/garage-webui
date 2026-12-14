import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { garageFetch, garageFetchText } from "@/lib/api-client";
import { useState, useEffect } from "react";
import { useAuth } from "@/lib/auth-context";
import { isGarageV21OrV22 } from "@/lib/garage-v23";
import {
  fetchBucketsPage,
  fetchKeysPage,
  isEndpointNotFoundError,
  isGaragePreV25,
  isGarageV25Line,
  normalizeBucketInfoEntry,
  type PaginatedFetchResult,
} from "@/lib/garage-v25";

function useGarageToken() {
  const { adminToken } = useAuth();
  return adminToken;
}

// --- Cluster Status & Health ---

export interface DiskPartitionSpace {
  available: number;
  total: number;
}

export interface ConnectionParameters {
  region: string;
  s3Endpoint?: string | null;
  s3UsePathStyle?: boolean | null;
  k2vEndpoint?: string | null;
}

export interface NodeInfo {
  id: string;
  hostname: string;
  addr: string;
  isUp: boolean;
  draining?: boolean;
  resyncQueueLen?: number | null;
  zone: string;
  tags: string[];
  capacity: number | null;
  partitions: number | null;
  dataPartition: DiskPartitionSpace | null;
  metadataPartition?: DiskPartitionSpace | null;
  connectionParameters?: ConnectionParameters | null;
  garageVersion?: string;
  dbEngine?: string;
}

export interface ClusterStatus {
  nodes: NodeInfo[];
  layoutVersion: number;
  redundancy: number;
}

export interface HealthStatus {
  status: "healthy" | "degraded" | "unavailable";
  knownNodes: number;
  connectedNodes: number;
  storageUsed: number;
  partitions: number;
  items: number | null;
  bucketCount: number | null;
  totalObjectBytes?: number | null;
  dataAvail?: number | null;
  metadataAvail?: number | null;
  incompleteAvailInfo?: boolean | null;
  statsSource?: "v2.3" | "fallback" | "unavailable";
  statsStale?: boolean;
}

export interface ClusterStatistics {
  freeform?: string | null;
  bucketCount?: number | null;
  totalObjectCount?: number | null;
  totalObjectBytes?: number | null;
  dataAvail?: number | null;
  metadataAvail?: number | null;
  incompleteAvailInfo?: boolean | null;
}

export interface NodeBlockManagerStats {
  rcEntries: number;
  resyncQueueLen: number;
  resyncErrors: number;
}

export interface NodeTableStats {
  tableName: string;
  items: number;
  merkleItems: number;
  merkleQueueLen: number;
  insertQueueLen: number;
  gcQueueLen: number;
}

export interface NodeStatistics {
  freeform?: string | null;
  blockManagerStats?: NodeBlockManagerStats | null;
  tableStats?: NodeTableStats[] | null;
}

export interface MultiResponse<T> {
  success: Record<string, T>;
  error: Record<string, string>;
}

export function useClusterStatus(refetchInterval: number = 0) {
  const token = useGarageToken();
  return useQuery({
    queryKey: ["status"],
    queryFn: async () => {
        try {
            const [statusRes, layoutRes, nodeInfoRes] = await Promise.all([
                garageFetch<any>("/v2/GetClusterStatus"),
                garageFetch<any>("/v2/GetClusterLayout").catch(e => {
                    console.warn("Failed to fetch layout:", e);
                    return null;
                }),
                garageFetch<any>("/v2/GetNodeInfo?node=*").catch(e => {
                    console.warn("Failed to fetch node info:", e);
                    return null;
                })
            ]);

            // Calculate redundancy factor
            // We prefer calculating it from the total number of stored partitions,
            // as this reflects the actual replication factor (copies of data).
            // Garage standard partition count is 256.
            let redundancy = 3; 
            
            if (layoutRes && layoutRes.roles) {
                const totalPartitions = layoutRes.roles.reduce((acc: number, r: any) => acc + (r.storedPartitions || 0), 0);
                if (totalPartitions > 0) {
                    redundancy = Math.round(totalPartitions / 256);
                }
            } else if (layoutRes?.parameters?.zoneRedundancy) {
                const zr = layoutRes.parameters.zoneRedundancy;
                if (typeof zr === 'number') {
                    redundancy = zr;
                } else if (typeof zr === 'object' && 'atLeast' in zr) {
                    redundancy = zr.atLeast;
                } else if (zr === 'maximum') {
                    // If maximum, it equals the number of zones
                    const zones = new Set(layoutRes.roles.map((r: any) => r.zone).filter(Boolean));
                    redundancy = zones.size || 1;
                }
            }
            
            // Map API response to our interface
            const nodes: NodeInfo[] = statusRes.nodes.map((n: any) => {
                // Find partition count from layout roles
                let partitions = null;
                if (layoutRes && layoutRes.roles) {
                    const role = layoutRes.roles.find((r: any) => r.id === n.id);
                    if (role) {
                        partitions = role.storedPartitions;
                    }
                }

                // Find detailed node info (version, db engine)
                let detailedInfo = null;
                if (nodeInfoRes && nodeInfoRes.success && nodeInfoRes.success[n.id]) {
                    detailedInfo = nodeInfoRes.success[n.id];
                }

                return {
                    id: n.id,
                    hostname: n.hostname || detailedInfo?.hostname || "",
                    addr: n.addr || detailedInfo?.addr || "",
                    isUp: typeof n.isUp === "boolean" ? n.isUp : Boolean(detailedInfo?.isUp),
                    draining: Boolean(n.draining ?? detailedInfo?.draining ?? false),
                    resyncQueueLen:
                      typeof n.resyncQueueLen === "number" ? n.resyncQueueLen : null,
                    zone: n.role?.zone || detailedInfo?.role?.zone || "",
                    tags: n.role?.tags || detailedInfo?.role?.tags || [],
                    capacity: n.role?.capacity ?? detailedInfo?.role?.capacity ?? null,
                    partitions,
                    dataPartition: n.dataPartition || detailedInfo?.dataPartition || null,
                    metadataPartition: n.metadataPartition || detailedInfo?.metadataPartition || null,
                    connectionParameters: detailedInfo?.connectionParameters || null,
                    garageVersion: n.garageVersion || detailedInfo?.garageVersion,
                    dbEngine: detailedInfo?.dbEngine
                };
            });
            
            return {
                layoutVersion: statusRes.layoutVersion,
                nodes,
                redundancy
            };
        } catch (e) {
            console.error("ClusterStatus error:", e);
            throw e;
        }
    },
    refetchInterval,
    enabled: !!token,
    retry: false,
  });
}

export interface LocalNodeInfo {
  nodeId: string;
  hostname?: string | null;
  garageVersion: string;
  garageFeatures?: string[] | null;
  rustVersion: string;
  dbEngine: string;
  connectionParameters?: ConnectionParameters | null;
  addr?: string | null;
  isUp?: boolean | null;
  draining?: boolean | null;
  dataPartition?: DiskPartitionSpace | null;
  metadataPartition?: DiskPartitionSpace | null;
  role?: {
    zone: string;
    capacity: number | null;
    tags: string[];
  } | null;
}

export function useSelfNodeInfo() {
  const token = useGarageToken();
  return useQuery<LocalNodeInfo | null>({
    queryKey: ["self-node-info"],
    queryFn: async () => {
      const res = await garageFetch<MultiResponse<LocalNodeInfo>>("/v2/GetNodeInfo?node=self");
      const entries = Object.values(res?.success || {});
      return entries[0] || null;
    },
    enabled: !!token,
    staleTime: 60_000,
    retry: false,
  });
}

export function useClusterHealth(refetchInterval: number = 0) {
  const token = useGarageToken();
  const queryClient = useQueryClient();
  return useQuery<HealthStatus>({
    queryKey: ["health"],
    queryFn: async () => {
      const previous = queryClient.getQueryData<HealthStatus>(["health"]);
      let connectedNodes = 0;
      let knownNodes = 0;
      let storageUsed = 0;
      let items: number | null = null;
      let partitions = 0;
      let bucketCount: number | null = null;
      let totalObjectBytes: number | null = null;
      let dataAvail: number | null = null;
      let metadataAvail: number | null = null;
      let incompleteAvailInfo: boolean | null = null;
      let statsSource: "v2.3" | "fallback" | "unavailable" = "unavailable";
      let statsStale = false;
      let status: "healthy" | "degraded" | "unavailable" = "unavailable";

      try {
          // 1. Fetch Cluster Status, Layout, responding Admin node info (`node=self`), and Cluster Statistics
          const [statusRes, layoutRes, statsRes, selfNodeRes] = await Promise.all([
            garageFetch<any>("/v2/GetClusterStatus"),
            garageFetch<ClusterLayout>("/v2/GetClusterLayout").catch((layoutErr) => {
              console.warn("Failed to fetch layout for partition count:", layoutErr);
              return null;
            }),
            garageFetch<ClusterStatistics>("/v2/GetClusterStatistics").catch((statsErr) => {
              console.warn("Failed to fetch cluster statistics:", statsErr);
              return null;
            }),
            garageFetch<MultiResponse<LocalNodeInfo>>("/v2/GetNodeInfo?node=self").catch(() => null),
          ]);

          knownNodes = statusRes.nodes.length;
          connectedNodes = statusRes.nodes.filter((n: any) => n.isUp).length;
          
          status = connectedNodes === knownNodes && knownNodes > 0 ? "healthy" : 
                   connectedNodes > 0 ? "degraded" : "unavailable";

          if (layoutRes && layoutRes.roles) {
              partitions = layoutRes.roles.reduce((acc, role) => acc + (role.storedPartitions || 0), 0);
          }

          const selfNodeVersion = Object.values(selfNodeRes?.success || {})[0]?.garageVersion ?? null;
          const isConfirmedLegacyV21OrV22 = isGarageV21OrV22(selfNodeVersion);

          // 2. Use Garage v2.3+ structured cluster statistics when available
          const hasStructuredStats =
            statsRes != null &&
            (typeof statsRes.bucketCount === "number" ||
              typeof statsRes.totalObjectCount === "number" ||
              typeof statsRes.dataAvail === "number" ||
              typeof statsRes.metadataAvail === "number");

          if (hasStructuredStats && statsRes) {
            bucketCount = typeof statsRes.bucketCount === "number" ? statsRes.bucketCount : null;
            items = typeof statsRes.totalObjectCount === "number" ? statsRes.totalObjectCount : null;
            totalObjectBytes =
              typeof statsRes.totalObjectBytes === "number" ? statsRes.totalObjectBytes : null;
            storageUsed = totalObjectBytes ?? 0;
            dataAvail = typeof statsRes.dataAvail === "number" ? statsRes.dataAvail : null;
            metadataAvail =
              typeof statsRes.metadataAvail === "number" ? statsRes.metadataAvail : null;
            incompleteAvailInfo =
              typeof statsRes.incompleteAvailInfo === "boolean"
                ? statsRes.incompleteAvailInfo
                : null;
            statsSource = "v2.3";
          } else if (isConfirmedLegacyV21OrV22) {
            // ONLY run the legacy ListBuckets + per-bucket GetBucketInfo loop when the responding
            // Admin API node is explicitly confirmed to be Garage v2.1.x / v2.2.x.
            try {
              const buckets = await garageFetch<any[]>("/v2/ListBuckets");
              bucketCount = buckets.length;
              let accBytes = 0;
              let accItems = 0;
              
              const chunks = [];
              const chunkSize = 5;
              for (let i = 0; i < buckets.length; i += chunkSize) {
                  chunks.push(buckets.slice(i, i + chunkSize));
              }
              
              for (const chunk of chunks) {
                  await Promise.all(chunk.map(async (b: any) => {
                      try {
                          const info = await garageFetch<any>(`/v2/GetBucketInfo?id=${b.id}`);
                          accBytes += (info.bytes || 0);
                          accItems += (info.objects || 0);
                      } catch (err) {
                          console.warn(`Failed to fetch info for bucket ${b.id}`, err);
                      }
                  }));
              }
              storageUsed = accBytes;
              items = accItems;
              totalObjectBytes = accBytes;
              statsSource = "fallback";
            } catch (bucketErr) {
              console.error("Failed to fetch buckets for stats:", bucketErr);
              statsStale = true;
            }
          } else {
            // Responding node is v2.3+ (with failed/incomplete stats) or version is unknown:
            // never trigger an N+1 storm; preserve previous cached stats and mark stale.
            statsStale = true;
            statsSource = previous?.statsSource || "unavailable";
            bucketCount = previous?.bucketCount ?? null;
            items = previous?.items ?? null;
            totalObjectBytes = previous?.totalObjectBytes ?? null;
            storageUsed = previous?.storageUsed ?? 0;
            dataAvail = previous?.dataAvail ?? null;
            metadataAvail = previous?.metadataAvail ?? null;
            incompleteAvailInfo = true;
          }

      } catch (e) {
        console.error("Failed to fetch cluster health via API:", e);
        status = "unavailable";
        statsStale = true;
      }

      return {
        status,
        knownNodes,
        connectedNodes,
        storageUsed,
        partitions,
        items,
        bucketCount,
        totalObjectBytes,
        dataAvail,
        metadataAvail,
        incompleteAvailInfo,
        statsSource,
        statsStale,
      };
    },
    refetchInterval,
    enabled: !!token,
    retry: false,
  });
}

export function useNodeStatistics(node: string = "*", refetchInterval: number = 0) {
  const token = useGarageToken();
  return useQuery<MultiResponse<NodeStatistics>>({
    queryKey: ["node-statistics", node],
    queryFn: () =>
      garageFetch<MultiResponse<NodeStatistics>>(
        `/v2/GetNodeStatistics?node=${encodeURIComponent(node)}`
      ),
    refetchInterval,
    enabled: !!token,
    retry: false,
  });
}

// --- Buckets ---

export interface Bucket {
  id: string;
  globalAliases: string[];
  localAliases?: any[];
  websiteAccess?: boolean | BucketWebsiteAccess;
  created?: string;
  objects?: number | null;
  bytes?: number | null;
  quotas?: {
    maxSize: number | null;
    maxObjects: number | null;
  } | null;
}

export interface CorsRule {
  ID?: string | null;
  AllowedOrigin: string[];
  AllowedMethod: string[];
  AllowedHeader?: string[];
  ExposeHeader?: string[];
  MaxAgeSeconds?: number | null;
}

export interface LifecycleFilter {
  Prefix?: string | null;
  ObjectSizeGreaterThan?: number | null;
  ObjectSizeLessThan?: number | null;
  And?: LifecycleFilter | null;
}

export interface LifecycleExpiration {
  Date?: string | null;
  Days?: number | null;
}

export interface LifecycleAbortIncompleteMpu {
  DaysAfterInitiation: number;
}

export interface LifecycleRule {
  ID?: string | null;
  Status: "Enabled" | "Disabled" | string;
  Filter?: LifecycleFilter | null;
  Expiration?: LifecycleExpiration | null;
  AbortIncompleteMultipartUpload?: LifecycleAbortIncompleteMpu | null;
}

export interface WebsiteCondition {
  HttpErrorCodeReturnedEquals?: number | null;
  KeyPrefixEquals?: string | null;
}

export interface WebsiteRedirect {
  HostName?: string | null;
  HttpRedirectCode?: number | null;
  Protocol?: string | null;
  ReplaceKeyPrefixWith?: string | null;
  ReplaceKeyWith?: string | null;
}

export interface WebsiteRoutingRule {
  Condition?: WebsiteCondition | null;
  Redirect: WebsiteRedirect;
}

export interface WebsiteConfig {
  indexDocument: string;
  errorDocument?: string | null;
  routingRules?: WebsiteRoutingRule[] | null;
}

/** Unified website configuration object returned by Garage v3.0+ in `GetBucketInfo.websiteAccess`. */
export interface BucketWebsiteAccess {
  enabled: boolean;
  indexDocument?: string | null;
  errorDocument?: string | null;
  routingRules?: WebsiteRoutingRule[] | null;
}

/** Bucket-level anonymous HTTP access configuration introduced in Garage v3.0.0-beta1. */
export interface BucketAnonymousAccess {
  allowedOperations: string[];
}

export interface BucketInfo extends Bucket {
  websiteAccess: boolean | BucketWebsiteAccess;
  websiteConfig?: WebsiteConfig | null;
  anonymousAccess?: BucketAnonymousAccess | null;
  tags?: Record<string, string> | null;
  corsRules?: CorsRule[] | null;
  lifecycleRules?: LifecycleRule[] | null;
  quotas: {
    maxSize: number | null;
    maxObjects: number | null;
  };
  keys: {
    accessKeyId: string;
    name: string;
    bucketLocalAliases?: string[];
    permissions: {
      read: boolean;
      write: boolean;
      owner: boolean;
    };
  }[];
}

export function useBuckets(options?: { includeStats?: boolean }) {
  const { mode, adminToken, s3Credentials } = useAuth();
  const includeStats = options?.includeStats ?? true;
  const selfNodeQuery = useSelfNodeInfo();
  const selfNodeVersion = selfNodeQuery.data?.garageVersion ?? null;
  const canQueryAdmin =
    mode === "ADMIN" &&
    !!adminToken &&
    (!includeStats || selfNodeQuery.isFetched);

  return useQuery<Bucket[]>({
    queryKey: ["buckets", mode, includeStats, includeStats ? selfNodeVersion : "light"],
    queryFn: async () => {
      if (mode === "S3" && s3Credentials) {
         const res = await fetch("/api/s3", {
            method: "POST",
            body: JSON.stringify({
                action: "listBuckets",
                config: s3Credentials
            })
         });
         if (!res.ok) {
             const err = await res.json().catch(() => ({}));
             throw new Error(err.error || res.statusText);
         }
         return res.json();
      }

      if (!includeStats) {
        const raw = await garageFetch<unknown>("/v2/ListBuckets");
        if (!Array.isArray(raw)) {
          throw new Error("Unexpected response format from /v2/ListBuckets: expected an array");
        }
        return raw as Bucket[];
      }

      // Garage v2.5+: single bulk request via /v2/ListBucketsInfo (never fall back to N+1 on 5xx)
      if (isGarageV25Line(selfNodeVersion)) {
        const bulk = await garageFetch<unknown>("/v2/ListBucketsInfo");
        if (!Array.isArray(bulk)) {
          throw new Error("Unexpected response format from /v2/ListBucketsInfo: expected an array");
        }
        return (bulk as BucketInfo[]).map(normalizeBucketInfoEntry);
      }

      if (!isGaragePreV25(selfNodeVersion)) {
        try {
          const bulk = await garageFetch<unknown>("/v2/ListBucketsInfo");
          if (!Array.isArray(bulk)) {
            throw new Error("Unexpected response format from /v2/ListBucketsInfo: expected an array");
          }
          return (bulk as BucketInfo[]).map(normalizeBucketInfoEntry);
        } catch (err) {
          if (!isEndpointNotFoundError(err)) {
            throw err;
          }
        }
      }

      const rawBuckets = await garageFetch<unknown>("/v2/ListBuckets");
      if (!Array.isArray(rawBuckets)) {
        throw new Error("Unexpected response format from /v2/ListBuckets: expected an array");
      }
      const buckets = rawBuckets as Bucket[];
      const detailedBuckets: Bucket[] = [];
      const chunkSize = 5;
      for (let i = 0; i < buckets.length; i += chunkSize) {
          const chunk = buckets.slice(i, i + chunkSize);
          const results = await Promise.all(chunk.map(async (b) => {
              try {
                  const info = await garageFetch<BucketInfo>(`/v2/GetBucketInfo?id=${encodeURIComponent(b.id)}`);
                  return normalizeBucketInfoEntry({ ...b, ...info });
              } catch (e) {
                  console.warn(`Failed to fetch info for bucket ${b.id}`, e);
                  return normalizeBucketInfoEntry({
                    id: b.id,
                    globalAliases: b.globalAliases,
                    localAliases: b.localAliases,
                    objects: undefined,
                    bytes: undefined,
                    quotas: undefined,
                  });
              }
          }));
          detailedBuckets.push(...results);
      }
      return detailedBuckets;
    },
    enabled: mode === "S3" ? !!s3Credentials : canQueryAdmin,
    retry: false,
  });
}

export function useBucketsPage(params: {
  offset?: string | null;
  pageSize?: number;
  enabled?: boolean;
}) {
  const { mode, adminToken } = useAuth();
  const selfNodeQuery = useSelfNodeInfo();
  const selfNodeVersion = selfNodeQuery.data?.garageVersion ?? null;
  const pageSize = params.pageSize ?? 50;
  const offset = params.offset ?? null;

  return useQuery<PaginatedFetchResult<Bucket>>({
    queryKey: ["buckets", "page", offset, pageSize, selfNodeVersion],
    queryFn: () =>
      fetchBucketsPage({
        selfNodeVersion,
        offset,
        pageSize,
        fetchJson: <T,>(path: string) => garageFetch<T>(path),
      }),
    enabled:
      (params.enabled ?? true) &&
      mode === "ADMIN" &&
      !!adminToken &&
      selfNodeQuery.isFetched,
    retry: false,
  });
}

export function useBucketInfo(idOrAlias: string) {
  const token = useGarageToken();
  const isId = /^[0-9a-f]{64}$/i.test(idOrAlias);
  const param = isId ? `id=${idOrAlias}` : `globalAlias=${idOrAlias}`;
  return useQuery({
    queryKey: ["bucket", idOrAlias],
    queryFn: () => garageFetch<BucketInfo>(`/v2/GetBucketInfo?${param}`),
    enabled: !!idOrAlias && !!token,
    retry: false,
  });
}

export function useCreateBucket() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: { alias: string }) => 
      garageFetch<Bucket>("/v2/CreateBucket", {
        method: "POST",
        body: JSON.stringify({ globalAlias: data.alias }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["buckets"] });
    },
  });
}

export function useDeleteBucket() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => 
      garageFetch(`/v2/DeleteBucket?id=${id}`, {
        method: "POST",
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["buckets"] });
    },
  });
}

export interface UpdateBucketVariables {
  id: string;
  websiteAccess?: BucketWebsiteAccess;
  anonymousAccess?: BucketAnonymousAccess | null;
  quotas?: {
    maxSize?: number | null;
    maxObjects?: number | null;
  };
  corsRules?: CorsRule[] | null;
  lifecycleRules?: LifecycleRule[] | null;
  tags?: Record<string, string> | null;
}

export function useUpdateBucket() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: UpdateBucketVariables) => {
      const body: Record<string, unknown> = {};
      if (data.websiteAccess !== undefined) body.websiteAccess = data.websiteAccess;
      if (data.anonymousAccess !== undefined) body.anonymousAccess = data.anonymousAccess;
      if (data.quotas !== undefined) body.quotas = data.quotas;
      if (data.corsRules !== undefined) body.corsRules = data.corsRules;
      if (data.lifecycleRules !== undefined) body.lifecycleRules = data.lifecycleRules;
      if (data.tags !== undefined) body.tags = data.tags;
      return garageFetch<BucketInfo>(`/v2/UpdateBucket?id=${encodeURIComponent(data.id)}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    onSuccess: async (updated) => {
      if (updated && updated.id) {
        queryClient.setQueriesData<BucketInfo>(
          { queryKey: ["bucket"] },
          (prev) => (prev && prev.id === updated.id ? updated : prev)
        );
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["bucket"] }),
        queryClient.invalidateQueries({ queryKey: ["buckets"] }),
        queryClient.invalidateQueries({ queryKey: ["cors"] }),
      ]);
    },
  });
}

export function useAddBucketAlias() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: { id: string, alias: string }) => 
      garageFetch(`/v2/AddBucketAlias`, {
        method: "POST",
        body: JSON.stringify({
          bucketId: data.id,
          globalAlias: data.alias
        })
      }),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ["bucket", variables.id] });
      queryClient.invalidateQueries({ queryKey: ["buckets"] });
    },
  });
}

export function useRemoveBucketAlias() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: { id: string, alias: string }) => 
      garageFetch(`/v2/RemoveBucketAlias`, {
        method: "POST",
        body: JSON.stringify({
          bucketId: data.id,
          globalAlias: data.alias
        })
      }),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ["bucket", variables.id] });
      queryClient.invalidateQueries({ queryKey: ["buckets"] });
    },
  });
}

export function useAllowBucketKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: { bucketId: string, accessKeyId: string, permissions: { read?: boolean, write?: boolean, owner?: boolean } }) => 
      garageFetch(`/v2/AllowBucketKey`, {
        method: "POST",
        body: JSON.stringify({
          bucketId: data.bucketId,
          accessKeyId: data.accessKeyId,
          permissions: data.permissions
        }),
      }),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ["bucket"] });
      queryClient.invalidateQueries({ queryKey: ["key", variables.accessKeyId] });
    },
  });
}

export function useDenyBucketKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: { bucketId: string, accessKeyId: string, permissions: { read?: boolean, write?: boolean, owner?: boolean } }) => 
      garageFetch(`/v2/DenyBucketKey`, {
        method: "POST",
        body: JSON.stringify({
          bucketId: data.bucketId,
          accessKeyId: data.accessKeyId,
          permissions: data.permissions
        }),
      }),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ["bucket"] });
      queryClient.invalidateQueries({ queryKey: ["key", variables.accessKeyId] });
    },
  });
}

// --- Keys ---

export interface KeyInfo {
  id: string;
  accessKeyId?: string;
  name: string;
  created?: string | null;
  expiration?: string | null;
  expired?: boolean;
  permissions?: {
    createBucket: boolean;
  };
  bucketsCount?: number;
  totalLinkedBucketsCount?: number;
}

export interface KeyDetails extends KeyInfo {
  accessKeyId: string;
  secretAccessKey?: string;
  permissions: {
    createBucket: boolean;
  };
  buckets: {
    id: string;
    globalAliases: string[];
    localAliases?: string[];
    permissions: {
      read: boolean;
      write: boolean;
      owner: boolean;
    };
  }[];
}

export function useKeys() {
  const token = useGarageToken();
  return useQuery({
    queryKey: ["keys"],
    queryFn: () => garageFetch<KeyInfo[]>("/v2/ListKeys"),
    enabled: !!token,
    retry: false,
  });
}

export function useKeysPage(params: {
  offset?: string | null;
  pageSize?: number;
  enabled?: boolean;
}) {
  const token = useGarageToken();
  const selfNodeQuery = useSelfNodeInfo();
  const selfNodeVersion = selfNodeQuery.data?.garageVersion ?? null;
  const pageSize = params.pageSize ?? 50;
  const offset = params.offset ?? null;

  return useQuery<PaginatedFetchResult<KeyInfo>>({
    queryKey: ["keys", "page", offset, pageSize, selfNodeVersion],
    queryFn: () =>
      fetchKeysPage({
        selfNodeVersion,
        offset,
        pageSize,
        fetchJson: <T,>(path: string) => garageFetch<T>(path),
      }),
    enabled: (params.enabled ?? true) && !!token && selfNodeQuery.isFetched,
    retry: false,
  });
}

export function useKeyInfo(id: string, showSecretKey: boolean = false) {
  const token = useGarageToken();
  return useQuery({
    queryKey: ["key", id, showSecretKey],
    queryFn: () => garageFetch<KeyDetails>(`/v2/GetKeyInfo?id=${id}${showSecretKey ? '&showSecretKey=true' : ''}`),
    enabled: !!id && !!token,
    retry: false,
  });
}

export function useCreateKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: any) => 
      garageFetch<{ accessKeyId: string, secretAccessKey: string }>("/v2/CreateKey", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["keys"] });
    },
  });
}

export function useDeleteKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => 
      garageFetch(`/v2/DeleteKey?id=${id}`, {
        method: "POST",
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["keys"] });
    },
  });
}

export function useUpdateKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: { accessKeyId: string, name?: string, allow?: { createBucket?: boolean }, deny?: { createBucket?: boolean } }) => 
      garageFetch(`/v2/UpdateKey?id=${data.accessKeyId}`, {
        method: "POST",
        body: JSON.stringify({
          name: data.name,
          allow: data.allow,
          deny: data.deny
        }),
      }),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ["key", variables.accessKeyId] });
      queryClient.invalidateQueries({ queryKey: ["keys"] });
    },
  });
}

// --- Layout ---

export interface ComputationStatNode {
  id: string;
  tags: string[];
  storedPartitions: number;
  newPartitions: number;
  totalCapacity: number;
  usableCapacity: number;
}

export interface ComputationStatZone {
  name: string;
  nodes: ComputationStatNode[];
  totalReplicatedPartitions: number;
  uniquePartitions: number;
  totalCapacity: number;
  usableCapacity: number;
}

export interface ComputationStat {
  replicationFactor: number;
  effectiveZoneRedundancy: number;
  partitionSize: number;
  previousPartitionSize?: number | null;
  lowPartitionSize: boolean;
  usableCapacity: number;
  totalCapacity: number;
  effectiveCapacity: number;
  lowUsableCapacity: boolean;
  totalMovedPartitions?: number | null;
  zones: ComputationStatZone[];
}

export interface ClusterLayout {
  version: number;
  parameters?: {
    zoneRedundancy?: { atLeast: number } | "maximum" | number;
    [key: string]: any;
  };
  partitionSize?: number;
  roles: {
    id: string;
    zone: string;
    capacity: number | null;
    tags: string[];
    storedPartitions?: number;
    usableCapacity?: number;
  }[];
  stagedRoleChanges: {
    id: string;
    zone?: string;
    capacity?: number | null;
    tags?: string[];
    remove?: boolean;
  }[];
  stagedParameters?: Record<string, unknown> | null;
}

export type PreviewClusterLayoutResponse =
  | { error: string }
  | {
      message: string[];
      newLayout: ClusterLayout;
      statistics?: ComputationStat | null;
    };

export interface ApplyClusterLayoutResponse {
  message: string[];
  layout: ClusterLayout;
  statistics?: ComputationStat | null;
}

export function useClusterLayout() {
  return useQuery({
    queryKey: ["layout"],
    queryFn: () => garageFetch<ClusterLayout>("/v2/GetClusterLayout"),
  });
}

export function usePreviewClusterLayout() {
  return useMutation({
    mutationFn: () =>
      garageFetch<PreviewClusterLayoutResponse>("/v2/PreviewClusterLayoutChanges", {
        method: "POST",
      }),
  });
}

export function useApplyClusterLayout() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (version: number) =>
      garageFetch<ApplyClusterLayoutResponse>(`/v2/ApplyClusterLayout`, {
        method: "POST",
        body: JSON.stringify({ version }),
      }),
    onSuccess: async (data) => {
      if (data?.layout) {
        queryClient.setQueryData(["layout"], data.layout);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["layout"] }),
        queryClient.invalidateQueries({ queryKey: ["status"] }),
        queryClient.invalidateQueries({ queryKey: ["health"] }),
        queryClient.invalidateQueries({ queryKey: ["node-statistics"] }),
      ]);
    },
  });
}

export function useRevertClusterLayout() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      garageFetch<ClusterLayout>(`/v2/RevertClusterLayout`, {
        method: "POST",
      }),
    onSuccess: async (data) => {
      if (data) {
        queryClient.setQueryData(["layout"], data);
      }
      await queryClient.invalidateQueries({ queryKey: ["layout"] });
    },
  });
}

export function useUpdateNodeRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: { id: string, zone?: string, capacity?: number | null, tags?: string[], remove?: boolean }) => {
      return garageFetch<ClusterLayout>(`/v2/UpdateClusterLayout`, {
        method: "POST",
        body: JSON.stringify({
          roles: [data]
        }),
      });
    },
    onSuccess: async (data) => {
      if (data) {
        queryClient.setQueryData(["layout"], data);
      }
      await queryClient.invalidateQueries({ queryKey: ["layout"] });
    },
  });
}

// --- Nodes ---

export function useConnectNode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (addr: string) => 
      garageFetch(`/v2/ConnectClusterNodes`, {
        method: "POST",
        body: JSON.stringify([addr]),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["status"] });
    },
  });
}

// --- S3 Proxy ---

export function useConfigureCors() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ bucket, config, origins }: { bucket: string, config: any, origins?: string[] }) => {
      const res = await fetch("/api/s3", {
        method: "POST",
        body: JSON.stringify({
          action: "configure-cors",
          config,
          params: { bucket, origins }
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to configure CORS");
      }
      return res.json();
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["cors"] }),
        queryClient.invalidateQueries({ queryKey: ["bucket"] }),
        queryClient.invalidateQueries({ queryKey: ["buckets"] }),
      ]);
    },
  });
}

export function useGetCors(bucket: string, config: any) {
  return useQuery({
    queryKey: ["cors", bucket],
    queryFn: async () => {
        if (!config) return null;
        const res = await fetch("/api/s3", {
            method: "POST",
            body: JSON.stringify({
                action: "get-cors",
                config,
                params: { bucket }
            }),
        });
        if (!res.ok) {
             const err = await res.json();
             throw new Error(err.error || "Failed to get CORS");
        }
        return res.json();
    },
    enabled: !!config && !!bucket
  });
}
