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

export interface BucketIndexManifest {
  activeGeneration: string;
  indexedObjects: number;
  scanStartedAt: string;
  scanCompletedAt: string;
  schemaVersion: number;
  isKeyOrderMonotonic?: boolean;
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
export function computePrefixUpperBound(prefix: string): string | null;
export function escapeFts5LiteralPhrase(foldedQuery: string): string;
export function isSearchIndexEnabled(env?: NodeJS.ProcessEnv): boolean;
export function getSearchIndexRootDir(env?: NodeJS.ProcessEnv): string;
export function getBucketIndexDir(scope: IndexScopeLike, rootDir?: string): string;
export function readBucketManifest(scope: IndexScopeLike, rootDir?: string): BucketIndexManifest | null;
export function readDirtyMarker(scope: IndexScopeLike, rootDir?: string): { requestedAt: string; reason: string } | null;
export function writeDirtyMarker(scope: IndexScopeLike, reason?: string, rootDir?: string): { requestedAt: string; reason: string };
export function clearDirtyMarker(scope: IndexScopeLike, rootDir?: string): void;
export function isBucketConfiguredForIndex(bucketId: string, configPath?: string): boolean;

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
  options?: { rootDir?: string; retentionMs?: number }
): number;

export function buildBucketIndexGeneration(
  scope: IndexScopeLike,
  s3Client: S3Client,
  options: {
    bucketName: string;
    rootDir?: string;
    listRequestsPerSecond?: number;
    retentionMs?: number;
    signal?: AbortSignal;
  }
): Promise<{ skipped: boolean; reason?: string; manifest?: BucketIndexManifest; pagesFetched?: number }>;
