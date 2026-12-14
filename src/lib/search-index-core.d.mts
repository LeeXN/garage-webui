import type { S3Client } from "@aws-sdk/client-s3";

export const SCHEMA_VERSION: number;

export interface IndexScopeLike {
  clusterId: string;
  bucketId: string;
}

export type SearchIndexState =
  | "disabled"
  | "building"
  | "ready"
  | "refreshing"
  | "stale"
  | "failed";

export interface RetiredGenerationEntry {
  generation: string;
  retiredAt: string;
}

export interface BucketIndexManifest {
  activeGeneration: string;
  indexedObjects: number;
  scanStartedAt: string;
  scanCompletedAt: string;
  schemaVersion: number;
  isKeyOrderMonotonic?: boolean;
  retiredGenerations?: RetiredGenerationEntry[];
}

export interface BucketIndexStatus {
  enabled: boolean;
  state: SearchIndexState;
  activeGeneration: string | null;
  indexedObjects: number;
  updatedAt: string | null;
  lastError: string | null;
  dirty: boolean;
  stale: boolean;
  isKeyOrderMonotonic?: boolean;
}

export interface IndexQuerySuccess {
  ok: true;
  generation: string;
  items: {
    Key: string;
    Size: number;
    LastModified: string | null;
    ETag: string | null;
  }[];
  complete: boolean;
  nextLastId: number | null;
  scannedObjects: number | null;
}

export interface IndexQueryFailure {
  ok: false;
  reason: string;
  error?: string;
}

export type IndexQueryResult = IndexQuerySuccess | IndexQueryFailure;

export function foldNameCore(value: string): string;
export function extractFilenameCore(key: string): string;
export function compareUtf8KeysCore(a: string, b: string): number;
export function resolveTrustedClusterIdCore(env?: NodeJS.ProcessEnv): string;
export function getAllowedS3EndpointOriginsCore(env?: NodeJS.ProcessEnv): Set<string>;
export function isAllowedS3EndpointCore(candidate: string, env?: NodeJS.ProcessEnv): boolean;
export function resolvePhysicalBucketIdCore(params: {
  adminBaseUrl?: string;
  adminToken?: string;
  accessKeyId: string;
  bucketNameOrAlias: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{
  bucketId: string;
  permissions: { read: boolean; write: boolean; owner: boolean };
  readableBucketIds: string[];
  anyWriteOrOwner: boolean;
  createBucketPermission: boolean;
} | null>;
export function computePrefixUpperBound(prefix: string): string | null;
export function escapeFts5LiteralPhrase(foldedQuery: string): string;
export function isSearchIndexEnabled(env?: NodeJS.ProcessEnv): boolean;
export function getSearchIndexRootDir(env?: NodeJS.ProcessEnv): string;
export function getBucketIndexDir(scope: IndexScopeLike, rootDir?: string): string;
export function readBucketManifest(scope: IndexScopeLike, rootDir?: string): BucketIndexManifest | null;
export function readDirtyMarker(scope: IndexScopeLike, rootDir?: string): { requestedAt: string; latestAt?: string; reason: string; force?: boolean } | null;
export function writeDirtyMarker(
  scope: IndexScopeLike,
  reason?: string,
  rootDir?: string,
  options?: { force?: boolean }
): { requestedAt: string; latestAt: string; reason: string; force: boolean; coalesced: boolean };
export function clearDirtyMarker(scope: IndexScopeLike, rootDir?: string): void;
export function isBucketConfiguredForIndex(bucketId: string, configPath?: string): boolean;
export function checkAvailableDiskSpace(
  targetDir: string,
  minFreeBytes?: number
): { ok: boolean; freeBytes: number | null; threshold?: number };

export function getBucketIndexStatus(
  scope: IndexScopeLike,
  options?: {
    env?: NodeJS.ProcessEnv;
    rootDir?: string;
    enabled?: boolean;
    maxStaleSeconds?: number;
    configured?: boolean;
  }
): BucketIndexStatus;

export function querySearchIndex(options: {
  scope: IndexScopeLike;
  query: string;
  prefix?: string;
  limit?: number;
  generation?: string;
  lastId?: number;
  rootDir?: string;
  maxShortQueryScanRows?: number;
}): IndexQueryResult;

export function cleanupOldGenerations(
  scope: IndexScopeLike,
  options?: { rootDir?: string; retentionMs?: number; nowMs?: number }
): number;

export function buildBucketIndexGeneration(
  scope: IndexScopeLike,
  s3Client: S3Client,
  options: {
    bucketName: string;
    rootDir?: string;
    listRequestsPerSecond?: number;
    retentionMs?: number;
    minFreeBytes?: number;
    signal?: AbortSignal;
    verifyBucketIdentity?: (stage: "pre-build" | "pre-publish") => Promise<void>;
  }
): Promise<{ skipped: boolean; reason?: string; manifest?: BucketIndexManifest; pagesFetched?: number }>;

export interface QueryWorkerPool {
  enqueue(
    options: {
      scope: IndexScopeLike;
      query: string;
      prefix?: string;
      limit?: number;
      generation?: string;
      lastId?: number;
      rootDir: string;
      maxShortQueryScanRows: number;
    },
    params?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      maxQueue?: number;
    }
  ): Promise<IndexQueryResult>;
  shutdown(): Promise<void>;
  getStats(): {
    liveWorkers: number;
    maxConcurrentWorkers: number;
    spawnCount: number;
    queued: number;
    hasInFlight: boolean;
    isTerminating: boolean;
  };
}

export function createQueryWorkerPool(options?: {
  resolveCorePath?: () => string | null;
  createWorker?: (corePath: string) => import("node:worker_threads").Worker;
  makeError?: (message: string, status: number, code: string) => Error;
}): QueryWorkerPool;
