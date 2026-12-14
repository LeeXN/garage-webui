#!/usr/bin/env node
/**
 * Standalone background Search Index Worker for Garage WebUI.
 *
 * Security invariants:
 * - Always uses the single server-configured internal S3_API_ENDPOINT paired with
 *   GARAGE_API_BASE_URL (per-bucket endpoint overrides are rejected so Admin API and
 *   S3 API cannot point to different clusters).
 * - Requires GARAGE_ADMIN_TOKEN and verifies via Garage Admin API (pre-build & pre-publish)
 *   that:
 *     1. (accessKeyId, bucketName) resolves to the exact configured physical bucketId.
 *     2. The worker key has read permission on that bucket AND ONLY that single bucket
 *        (preventing ABA alias-swap cross-bucket leakage during long scans; if the alias
 *        is swapped to another bucket mid-scan, Garage S3 immediately denies access!).
 * - Cooldown delays non-forced dirty rebuilds without dropping dirty.json events.
 * - Exponential backoff applies to repeated failures, including restored failed force requests.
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
const DIRTY_COOLDOWN_MS = Math.max(0, Number(process.env.SEARCH_INDEX_DIRTY_COOLDOWN_SECONDS || 60) * 1000);

/** @type {Map<string, { failures: number, nextRetryAt: number, lastFailedForceAt: string | null }>} */
const failureBackoff = new Map();

export function evaluateRebuildDecision(scope, bucketCfg, options) {
  const {
    defaultIntervalSec,
    rootDir,
    dirtyCooldownMs = DIRTY_COOLDOWN_MS,
    nowMs = Date.now(),
    backoffState = null,
  } = options;

  const dirty = readDirtyMarker(scope, rootDir);
  const manifest = readBucketManifest(scope, rootDir);

  // A `force` dirty marker only bypasses failure backoff if it is strictly newer than
  // the failed force attempt (prevents infinite rapid retry storm after a failed admin refresh).
  const isNewForceRequest =
    Boolean(dirty?.force) &&
    (!backoffState?.lastFailedForceAt || dirty.requestedAt !== backoffState.lastFailedForceAt);

  if (isNewForceRequest) {
    return { rebuild: true, reason: `forced dirty (${dirty.reason || "admin"})`, dirty };
  }

  if (backoffState && nowMs < backoffState.nextRetryAt) {
    const remainingSec = Math.ceil((backoffState.nextRetryAt - nowMs) / 1000);
    return { rebuild: false, reason: `backoff (${remainingSec}s remaining)`, dirty };
  }

  if (dirty) {
    // Delay (never drop) non-forced dirty rebuilds during cooldown after a recent build
    if (!dirty.force && dirtyCooldownMs > 0 && manifest?.scanCompletedAt) {
      const sinceBuildMs = nowMs - Date.parse(manifest.scanCompletedAt);
      if (Number.isFinite(sinceBuildMs) && sinceBuildMs < dirtyCooldownMs) {
        const waitSec = Math.ceil((dirtyCooldownMs - sinceBuildMs) / 1000);
        return { rebuild: false, reason: `dirty cooldown (${waitSec}s remaining)`, dirty };
      }
    }
    return { rebuild: true, reason: `dirty (${dirty.reason || "requested"})`, dirty };
  }

  if (!manifest || !manifest.scanCompletedAt) {
    return { rebuild: true, reason: "initial build", dirty: null };
  }

  const intervalSec = Math.max(
    60,
    Number(bucketCfg.refreshIntervalSeconds || defaultIntervalSec)
  );
  const elapsedSec = (nowMs - Date.parse(manifest.scanCompletedAt)) / 1000;
  if (!Number.isFinite(elapsedSec) || elapsedSec >= intervalSec) {
    return {
      rebuild: true,
      reason: `scheduled refresh (${Math.round(elapsedSec)}s >= ${intervalSec}s)`,
      dirty: null,
    };
  }
  return { rebuild: false, reason: "fresh", dirty: null };
}

function createWorkerS3Client(bucketCfg) {
  // Reject per-bucket endpoint overrides to guarantee Admin API and S3 API belong to the same cluster
  const serverEndpoint = (process.env.S3_API_ENDPOINT || "http://localhost:3900").trim().replace(/\/+$/, "");
  if (bucketCfg.endpoint && bucketCfg.endpoint.trim()) {
    const cfgOrigin = new URL(bucketCfg.endpoint.trim()).origin.toLowerCase();
    const srvOrigin = new URL(serverEndpoint).origin.toLowerCase();
    if (cfgOrigin !== srvOrigin) {
      throw new Error(
        `Per-bucket S3 endpoint override (${cfgOrigin}) is not allowed; worker must use server S3_API_ENDPOINT (${srvOrigin})`
      );
    }
  }

  const region = process.env.S3_API_REGION || bucketCfg.region || "garage";
  return new S3Client({
    region,
    endpoint: serverEndpoint,
    credentials: {
      accessKeyId: bucketCfg.accessKeyId,
      secretAccessKey: bucketCfg.secretAccessKey,
    },
    forcePathStyle: true,
    maxAttempts: 2,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

/**
 * Verifies via Garage Admin API that:
 * 1. (accessKeyId, bucketName) resolves to the exact configured physical bucketId.
 * 2. The key has read permission on that bucket.
 * 3. The key is strictly scoped to ONLY this single physical bucket (eliminates ABA alias-swap
 *    cross-bucket leakage because Garage S3 will return 403 if the alias is ever swapped to
 *    another bucket mid-scan).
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
  if (
    resolved.permissions.write ||
    resolved.permissions.owner ||
    resolved.anyWriteOrOwner ||
    resolved.createBucketPermission
  ) {
    throw new Error(
      `[${stage}] Worker key ${bucketCfg.accessKeyId} has write/owner/createBucket permissions. Index worker keys must be strictly read-only.`
    );
  }
  const otherReadable = (resolved.readableBucketIds || []).filter((id) => id !== bucketCfg.bucketId);
  if (otherReadable.length > 0) {
    throw new Error(
      `[${stage}] Worker key ${bucketCfg.accessKeyId} has read access to ${otherReadable.length} other bucket(s). Each indexed bucket must use a dedicated single-bucket read-only key to prevent ABA cross-bucket leakage.`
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

      cleanupOldGenerations(scope, { rootDir, retentionMs: cursorTtlMs + 60_000 });

      const decision = runOnce
        ? { rebuild: true, reason: "--once", dirty: readDirtyMarker(scope, rootDir) }
        : evaluateRebuildDecision(scope, bucketCfg, {
            defaultIntervalSec,
            rootDir,
            dirtyCooldownMs: DIRTY_COOLDOWN_MS,
            backoffState: failureBackoff.get(scope.bucketId) || null,
          });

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
        const prev = failureBackoff.get(scope.bucketId) || {
          failures: 0,
          nextRetryAt: 0,
          lastFailedForceAt: null,
        };
        const failures = prev.failures + 1;
        const backoffMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, failures - 1));
        failureBackoff.set(scope.bucketId, {
          failures,
          nextRetryAt: Date.now() + backoffMs,
          lastFailedForceAt: decision.dirty?.force ? decision.dirty.requestedAt : prev.lastFailedForceAt,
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
      break;
    }
  }
}

// Allow unit testing exported helpers without starting the daemon loop
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("index-worker.mjs") || process.argv[1].endsWith("index-worker"));

if (isDirectRun) {
  main().catch((err) => {
    console.error("[index-worker] Fatal error:", err?.message || String(err));
    process.exit(1);
  });
}
