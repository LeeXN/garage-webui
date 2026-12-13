#!/usr/bin/env node
/**
 * Standalone background Search Index Worker for Garage WebUI.
 *
 * Security requirements:
 * - Requires GARAGE_ADMIN_TOKEN & GARAGE_API_BASE_URL so the worker can verify
 *   physical bucket identity (bucketName -> bucketId) via Garage Admin API
 *   BOTH before starting a scan AND before publishing a new generation.
 * - Uses the exact same trusted Cluster ID resolver and S3 Endpoint allowlist
 *   as the WebUI server.
 *
 * Usage:
 *   node scripts/index-worker.mjs          # Run continuously
 *   node scripts/index-worker.mjs --once   # Run one build/refresh pass and exit
 */

import { setTimeout as delay } from "node:timers/promises";
import { S3Client } from "@aws-sdk/client-s3";
import {
  buildBucketIndexGeneration,
  cleanupOldGenerations,
  getSearchIndexRootDir,
  isAllowedS3EndpointCore,
  isSearchIndexEnabled,
  loadIndexConfigFile,
  readBucketManifest,
  readDirtyMarker,
  resolvePhysicalBucketIdCore,
  resolveTrustedClusterIdCore,
} from "../src/lib/search-index-core.mjs";

const runOnce = process.argv.includes("--once");
const BASE_BACKOFF_MS = Math.max(5_000, Number(process.env.SEARCH_INDEX_BACKOFF_BASE_SECONDS || 30) * 1000);
const MAX_BACKOFF_MS = Math.max(BASE_BACKOFF_MS, Number(process.env.SEARCH_INDEX_BACKOFF_MAX_SECONDS || 1800) * 1000);

/** @type {Map<string, { failures: number, nextRetryAt: number }>} */
const failureBackoff = new Map();

function shouldRebuildBucket(scope, bucketCfg, defaultIntervalSec, rootDir) {
  const dirty = readDirtyMarker(scope, rootDir);
  const backoff = failureBackoff.get(scope.bucketId);

  // Forced admin refresh bypasses failure backoff
  if (dirty?.force) {
    return { rebuild: true, reason: `forced dirty (${dirty.reason || "admin"})` };
  }

  if (backoff && Date.now() < backoff.nextRetryAt) {
    const remainingSec = Math.ceil((backoff.nextRetryAt - Date.now()) / 1000);
    return { rebuild: false, reason: `backoff (${remainingSec}s remaining)` };
  }

  if (dirty) {
    return { rebuild: true, reason: `dirty (${dirty.reason || "requested"})` };
  }
  const manifest = readBucketManifest(scope, rootDir);
  if (!manifest || !manifest.scanCompletedAt) {
    return { rebuild: true, reason: "initial build" };
  }
  const intervalSec = Math.max(
    60,
    Number(bucketCfg.refreshIntervalSeconds || defaultIntervalSec)
  );
  const elapsedSec = (Date.now() - Date.parse(manifest.scanCompletedAt)) / 1000;
  if (!Number.isFinite(elapsedSec) || elapsedSec >= intervalSec) {
    return { rebuild: true, reason: `scheduled refresh (${Math.round(elapsedSec)}s >= ${intervalSec}s)` };
  }
  return { rebuild: false, reason: "fresh" };
}

function createWorkerS3Client(bucketCfg) {
  const requestedEndpoint = bucketCfg.endpoint?.trim();
  const endpoint = (requestedEndpoint || process.env.S3_API_ENDPOINT || "http://localhost:3900").replace(/\/+$/, "");

  if (!isAllowedS3EndpointCore(endpoint)) {
    throw new Error(`Untrusted S3 endpoint in worker config is not in server allowlist: ${endpoint}`);
  }

  const region = bucketCfg.region || process.env.S3_API_REGION || "garage";
  return new S3Client({
    region,
    endpoint,
    credentials: {
      accessKeyId: bucketCfg.accessKeyId,
      secretAccessKey: bucketCfg.secretAccessKey,
    },
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

/**
 * Verifies via Garage Admin API that (accessKeyId, bucketName) resolves to the exact
 * configured physical bucketId and retains read permission.
 */
async function verifyWorkerBucketIdentity({ adminBaseUrl, adminToken, bucketCfg, stage, signal }) {
  const resolved = await resolvePhysicalBucketIdCore({
    adminBaseUrl,
    adminToken,
    accessKeyId: bucketCfg.accessKeyId,
    bucketNameOrAlias: bucketCfg.bucketName,
    signal,
    timeoutMs: 10_000,
  });

  if (!resolved) {
    throw new Error(
      `[${stage}] Unable to verify physical bucket ID for key=${bucketCfg.accessKeyId} bucket=${bucketCfg.bucketName} via Garage Admin API`
    );
  }
  if (resolved.bucketId !== bucketCfg.bucketId) {
    throw new Error(
      `[${stage}] Physical bucket ID mismatch for "${bucketCfg.bucketName}": expected ${bucketCfg.bucketId}, resolved ${resolved.bucketId}. Refusing to index to prevent cross-bucket leakage.`
    );
  }
  if (!resolved.permissions.read) {
    throw new Error(
      `[${stage}] Worker key ${bucketCfg.accessKeyId} does not have read permission on bucket ${bucketCfg.bucketId}`
    );
  }
}

async function runPass(abortController) {
  if (!isSearchIndexEnabled()) {
    console.log("[index-worker] SEARCH_INDEX_ENABLED is not true; idle.");
    return;
  }

  const adminToken = process.env.GARAGE_ADMIN_TOKEN;
  const adminBaseUrl = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").replace(/\/+$/, "");
  if (!adminToken) {
    const msg =
      "[index-worker] GARAGE_ADMIN_TOKEN is required to verify physical bucket IDs before indexing; refusing to build.";
    if (runOnce) {
      throw new Error(msg);
    }
    console.error(msg);
    return;
  }

  const configPath = process.env.SEARCH_INDEX_CONFIG_FILE;
  if (!configPath) {
    console.warn("[index-worker] SEARCH_INDEX_CONFIG_FILE is not set; nothing to index.");
    return;
  }

  const cfg = loadIndexConfigFile(configPath);
  if (!cfg || !Array.isArray(cfg.buckets)) {
    console.warn(`[index-worker] No valid buckets array found in ${configPath}`);
    return;
  }

  const rootDir = getSearchIndexRootDir();
  // Always use the exact same clusterId resolution logic as WebUI
  const clusterId = resolveTrustedClusterIdCore();
  const defaultIntervalSec = Math.max(
    60,
    Number(process.env.SEARCH_INDEX_REFRESH_INTERVAL || 3600)
  );
  const maxConcurrent = Math.max(
    1,
    Number(process.env.SEARCH_INDEX_MAX_CONCURRENT_BUILDS || 1)
  );
  const listRps = Math.max(
    0.5,
    Number(process.env.SEARCH_INDEX_LIST_REQUESTS_PER_SECOND || 5)
  );
  const cursorTtlMs = Math.max(
    30_000,
    Number(process.env.SEARCH_CURSOR_TTL_SECONDS || 900) * 1000
  );

  const enabledBuckets = cfg.buckets.filter(
    (b) => b && b.enabled !== false && b.bucketId && b.bucketName && b.accessKeyId && b.secretAccessKey
  );

  let idx = 0;
  let hadFailure = false;

  async function workerLoop() {
    while (idx < enabledBuckets.length && !abortController.signal.aborted) {
      const bucketCfg = enabledBuckets[idx++];
      const scope = { clusterId, bucketId: bucketCfg.bucketId };

      // Clean up retired generations whose retiredAt + retentionMs has elapsed
      cleanupOldGenerations(scope, { rootDir, retentionMs: cursorTtlMs + 60_000 });

      const decision = runOnce
        ? { rebuild: true, reason: "--once" }
        : shouldRebuildBucket(scope, bucketCfg, defaultIntervalSec, rootDir);

      if (!decision.rebuild) continue;

      console.log(
        `[index-worker] Building index for bucket ${bucketCfg.bucketName} (${bucketCfg.bucketId.slice(0, 12)}...) — ${decision.reason}`
      );
      const started = Date.now();
      try {
        const client = createWorkerS3Client(bucketCfg);
        const res = await buildBucketIndexGeneration(scope, client, {
          bucketName: bucketCfg.bucketName,
          rootDir,
          listRequestsPerSecond: listRps,
          retentionMs: cursorTtlMs + 60_000,
          signal: abortController.signal,
          verifyBucketIdentity: async (stage) =>
            verifyWorkerBucketIdentity({
              adminBaseUrl,
              adminToken,
              bucketCfg,
              stage,
              signal: abortController.signal,
            }),
        });
        if (res.skipped) {
          console.log(`[index-worker] Skipped ${bucketCfg.bucketName}: ${res.reason}`);
        } else {
          failureBackoff.delete(scope.bucketId);
          const secs = ((Date.now() - started) / 1000).toFixed(2);
          console.log(
            `[index-worker] Published ${res.manifest.activeGeneration} for ${bucketCfg.bucketName}: ${res.manifest.indexedObjects} objects in ${secs}s`
          );
        }
      } catch (err) {
        hadFailure = true;
        const prev = failureBackoff.get(scope.bucketId) || { failures: 0, nextRetryAt: 0 };
        const failures = prev.failures + 1;
        const backoffMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, failures - 1));
        failureBackoff.set(scope.bucketId, {
          failures,
          nextRetryAt: Date.now() + backoffMs,
        });
        console.error(
          `[index-worker] Failed to index bucket ${bucketCfg.bucketName} (attempt ${failures}, next retry in ${Math.round(backoffMs / 1000)}s):`,
          err?.message || String(err)
        );
      }
    }
  }

  const runners = Array.from({ length: Math.min(maxConcurrent, enabledBuckets.length) }, () => workerLoop());
  await Promise.all(runners);

  if (runOnce && hadFailure) {
    process.exitCode = 1;
  }
}

async function main() {
  const abortController = new AbortController();
  const handleSignal = (sig) => {
    console.log(`[index-worker] Received ${sig}, shutting down gracefully...`);
    abortController.abort();
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  if (runOnce) {
    await runPass(abortController);
    return;
  }

  const pollIntervalMs = Math.max(
    2000,
    Number(process.env.SEARCH_INDEX_POLL_INTERVAL_MS || 5000)
  );
  console.log(`[index-worker] Started (poll=${pollIntervalMs}ms, dir=${getSearchIndexRootDir()})`);

  while (!abortController.signal.aborted) {
    await runPass(abortController);
    if (abortController.signal.aborted) break;
    try {
      await delay(pollIntervalMs, undefined, { signal: abortController.signal });
    } catch {
      // Aborted during sleep
      break;
    }
  }
}

main().catch((err) => {
  console.error("[index-worker] Fatal error:", err?.message || String(err));
  process.exit(1);
});
