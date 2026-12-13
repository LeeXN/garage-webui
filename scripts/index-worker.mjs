#!/usr/bin/env node
/**
 * Standalone background Search Index Worker for Garage WebUI.
 *
 * Reads bucket index targets from SEARCH_INDEX_CONFIG_FILE (JSON):
 * {
 *   "clusterId": "optional-cluster-id",
 *   "buckets": [
 *     {
 *       "bucketId": "<64-char physical bucket ID>",
 *       "bucketName": "<global or local alias used with S3 API>",
 *       "accessKeyId": "<read-only access key ID>",
 *       "secretAccessKey": "<read-only secret key>",
 *       "region": "garage",
 *       "endpoint": "http://garage:3900",
 *       "refreshIntervalSeconds": 3600,
 *       "enabled": true
 *     }
 *   ]
 * }
 *
 * Usage:
 *   node scripts/index-worker.mjs          # Run continuously
 *   node scripts/index-worker.mjs --once   # Run one build/refresh pass and exit
 */

import crypto from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import {
  buildBucketIndexGeneration,
  cleanupOldGenerations,
  getSearchIndexRootDir,
  isSearchIndexEnabled,
  loadIndexConfigFile,
  readBucketManifest,
  readDirtyMarker,
} from "../src/lib/search-index-core.mjs";

const runOnce = process.argv.includes("--once");

function resolveClusterId(config) {
  const explicit = config?.clusterId || process.env.SEARCH_INDEX_CLUSTER_ID;
  if (explicit && String(explicit).trim()) {
    return String(explicit).trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  }
  const adminBase = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").trim();
  try {
    const origin = new URL(adminBase).origin.toLowerCase();
    return "cluster-" + crypto.createHash("sha256").update(origin).digest("hex").slice(0, 12);
  } catch {
    return "default";
  }
}

function shouldRebuildBucket(scope, bucketCfg, defaultIntervalSec, rootDir) {
  const dirty = readDirtyMarker(scope, rootDir);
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
  const endpoint = bucketCfg.endpoint || process.env.S3_API_ENDPOINT || "http://localhost:3900";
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

async function runPass(abortController) {
  if (!isSearchIndexEnabled()) {
    console.log("[index-worker] SEARCH_INDEX_ENABLED is not true; idle.");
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
  const clusterId = resolveClusterId(cfg);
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
  async function workerLoop() {
    while (idx < enabledBuckets.length && !abortController.signal.aborted) {
      const bucketCfg = enabledBuckets[idx++];
      const scope = { clusterId, bucketId: bucketCfg.bucketId };

      // Clean up expired old generations even if no rebuild is due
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
        });
        if (res.skipped) {
          console.log(`[index-worker] Skipped ${bucketCfg.bucketName}: ${res.reason}`);
        } else {
          const secs = ((Date.now() - started) / 1000).toFixed(2);
          console.log(
            `[index-worker] Published ${res.manifest.activeGeneration} for ${bucketCfg.bucketName}: ${res.manifest.indexedObjects} objects in ${secs}s`
          );
        }
      } catch (err) {
        // Never log credentials
        console.error(
          `[index-worker] Failed to index bucket ${bucketCfg.bucketName}:`,
          err?.message || String(err)
        );
      }
    }
  }

  const runners = Array.from({ length: Math.min(maxConcurrent, enabledBuckets.length) }, () => workerLoop());
  await Promise.all(runners);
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
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, pollIntervalMs);
      abortController.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
    });
  }
}

main().catch((err) => {
  console.error("[index-worker] Fatal error:", err?.message || String(err));
  process.exit(1);
});
