import { S3Client, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { ScanCursorPayload } from "./search-auth";

export interface SearchObjectItem {
  Key: string;
  Size: number;
  LastModified: string | null;
  ETag: string | null;
}

export interface ScanSearchOptions {
  bucket: string;
  prefix?: string;
  query: string;
  limit?: number;
  cursor?: ScanCursorPayload | null;
  maxPages?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ScanSearchResult {
  items: SearchObjectItem[];
  complete: boolean;
  scannedObjects: number;
  pagesScanned: number;
  nextPageToken?: string;
  lastConsumedKey?: string;
}

/**
 * Normalizes and case-folds a string using Unicode NFC + lowercase.
 * Both live S3 scan and SQLite FTS5 index MUST use this exact function.
 */
export function foldName(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

/**
 * Extracts the filename portion of an S3 object key.
 * Returns empty string for directory marker objects (keys ending in "/").
 */
export function extractFilename(key: string): string {
  const slashIdx = key.lastIndexOf("/");
  return slashIdx === -1 ? key : key.slice(slashIdx + 1);
}

/**
 * Matches only the filename segment (never directory names), case-insensitively.
 * Assumes `foldedQuery` has already been passed through `foldName`.
 */
export function matchFilename(key: string, foldedQuery: string): boolean {
  if (!foldedQuery) return false;
  const filename = extractFilename(key);
  if (filename === "") return false;
  return foldName(filename).includes(foldedQuery);
}

/**
 * Compares two object keys in UTF-8 byte order (matching S3 / Garage / SQLite COLLATE BINARY).
 */
export function compareUtf8Keys(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function clampPageSize(requested?: number): number {
  const defaultSize = Math.min(200, Math.max(1, Number(process.env.SEARCH_SCAN_PAGE_SIZE || 100)));
  if (requested === undefined || requested === null || !Number.isFinite(requested)) {
    return defaultSize;
  }
  return Math.min(200, Math.max(1, Math.floor(requested)));
}

/**
 * Performs a flat, recursive, budgeted S3 ListObjectsV2 scan (omitting Delimiter).
 * Supports exact mid-page resumption without skipping or duplicating matching objects.
 */
export async function scanBucketObjects(
  client: S3Client,
  options: ScanSearchOptions
): Promise<ScanSearchResult> {
  const limit = clampPageSize(options.limit);
  const maxPages = Math.max(
    1,
    options.maxPages ?? Number(process.env.SEARCH_SCAN_MAX_PAGES_PER_REQUEST || 10)
  );
  const timeoutMs = Math.max(
    500,
    options.timeoutMs ?? Number(process.env.SEARCH_SCAN_TIMEOUT_MS || 5000)
  );
  const foldedQuery = foldName(options.query);
  const prefix = options.prefix || undefined;

  const startTime = Date.now();
  const items: SearchObjectItem[] = [];

  let currentPageToken: string | undefined = options.cursor?.pageToken;
  let resumeAfterKey: string | undefined = options.cursor?.lastConsumedKey;
  let scannedObjects = options.cursor?.scannedObjects || 0;
  let pagesScanned = 0;

  let complete = false;
  let nextPageToken: string | undefined;
  let lastConsumedKey: string | undefined;

  while (pagesScanned < maxPages) {
    if (options.signal?.aborted) {
      break;
    }
    if (pagesScanned > 0 && Date.now() - startTime >= timeoutMs) {
      break;
    }

    const page = await client.send(
      new ListObjectsV2Command({
        Bucket: options.bucket,
        Prefix: prefix,
        // Intentionally omit Delimiter for flat recursive enumeration
        MaxKeys: 1000,
        ContinuationToken: currentPageToken,
      }),
      options.signal ? { abortSignal: options.signal } : undefined
    );

    pagesScanned += 1;
    const contents = page.Contents || [];
    const isTruncated = Boolean(page.IsTruncated && page.NextContinuationToken);

    let stoppedMidPage = false;
    for (let i = 0; i < contents.length; i++) {
      const obj = contents[i];
      const key = obj.Key;
      if (!key) continue;

      // Skip items already consumed from this exact S3 page in a prior request
      if (resumeAfterKey !== undefined) {
        if (compareUtf8Keys(key, resumeAfterKey) <= 0) {
          continue;
        }
      }

      scannedObjects += 1;

      if (matchFilename(key, foldedQuery)) {
        items.push({
          Key: key,
          Size: obj.Size ?? 0,
          LastModified: obj.LastModified ? obj.LastModified.toISOString() : null,
          ETag: obj.ETag ?? null,
        });

        if (items.length >= limit) {
          const hasMoreInPage = i < contents.length - 1;
          if (hasMoreInPage) {
            // Re-read this exact S3 page on the next call and resume strictly after `key`
            nextPageToken = currentPageToken;
            lastConsumedKey = key;
            complete = false;
          } else if (isTruncated) {
            // Finished this page right on the last item; advance to next S3 page
            nextPageToken = page.NextContinuationToken;
            lastConsumedKey = undefined;
            complete = false;
          } else {
            complete = true;
            nextPageToken = undefined;
            lastConsumedKey = undefined;
          }
          stoppedMidPage = true;
          break;
        }
      }
    }

    // Only apply resumeAfterKey to the first page fetched in this call
    resumeAfterKey = undefined;

    if (stoppedMidPage) {
      break;
    }

    if (!isTruncated) {
      complete = true;
      nextPageToken = undefined;
      lastConsumedKey = undefined;
      break;
    }

    // Advance to the next S3 page
    currentPageToken = page.NextContinuationToken;
    nextPageToken = currentPageToken;
    lastConsumedKey = undefined;

    // Check time budget before fetching another page
    if (Date.now() - startTime >= timeoutMs) {
      complete = false;
      break;
    }
  }

  return {
    items,
    complete,
    scannedObjects,
    pagesScanned,
    nextPageToken: complete ? undefined : nextPageToken,
    lastConsumedKey: complete ? undefined : lastConsumedKey,
  };
}
