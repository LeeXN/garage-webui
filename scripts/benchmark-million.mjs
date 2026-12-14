#!/usr/bin/env node
/**
 * Release Benchmark for Garage WebUI Recursive Search SQLite FTS5 Index & Worker Thread Pool.
 *
 * Matches Issue #1 scale:
 *   - 924,000 objects across 64,000 virtual directories (~14.4 files/dir)
 *   - Streaming page-by-page generation (1,000 objects/page, 924 pages, UTF-8 key order)
 *   - Measures:
 *       1. Full index build time, peak RSS memory, SQLite file size on disk
 *       2. Normal filename search P50 / P95 latency via Worker Thread
 *       3. 10-user concurrent search P50 / P95 latency via Worker Thread
 *       4. High-frequency keyword (".pdf") + very narrow Prefix latency & event-loop lag
 *       5. 100 consecutive rapid cancellations verifying worker count stays <= 1
 *
 * Note: S3 ListObjectsV2 is simulated locally via a streaming mock S3 client so this script
 * benchmarks the WebUI indexing & query engine independently of network/Garage cluster speed.
 * End-to-end Garage cluster impact (PUT/GET/LIST under live indexing) should be validated on
 * the target production/staging Garage cluster prior to release.
 *
 * Usage:
 *   node scripts/benchmark-million.mjs [--count=924000] [--dirs=64000]
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildBucketIndexGeneration,
  createQueryWorkerPool,
  getBucketIndexDir,
} from "../src/lib/search-index-core.mjs";

function parseIntArg(flag, fallback) {
  const prefix = `--${flag}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  if (!found) return fallback;
  const n = Number(found.slice(prefix.length));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const TOTAL_OBJECTS = parseIntArg("count", 924_000);
const TOTAL_DIRS = parseIntArg("dirs", 64_000);
const ORGS = 320;
const SUBDIRS_PER_ORG = Math.max(1, Math.floor(TOTAL_DIRS / ORGS)); // 200 -> 320 * 200 = 64,000 dirs

const EXTENSIONS = [".pdf", ".xlsx", ".zip", ".sql.gz", ".docx"];
const PREFIXES = ["backup", "archive", "invoice", "ledger", "snapshot"];

/**
 * Generates deterministic object #idx in STRICT ascending UTF-8 key order
 * across 64,000 virtual directories without holding 924,000 items in memory.
 */
function generateObjectAt(idx, baseDate) {
  const dirIndex = Math.floor((idx * TOTAL_DIRS) / TOTAL_OBJECTS);
  const orgIdx = Math.floor(dirIndex / SUBDIRS_PER_ORG);
  const subIdx = dirIndex % SUBDIRS_PER_ORG;
  const orgStr = String(orgIdx).padStart(3, "0");
  const subStr = String(subIdx).padStart(3, "0");
  const seqStr = String(idx).padStart(7, "0");

  let filename;
  if (idx === 123_456) {
    filename = "Needle_Annual_Report_2026.pdf";
  } else if (idx === 456_789) {
    filename = "Customer_Q4_Audit_Report.xlsx";
  } else if (idx === 789_012) {
    filename = "2026年度财务审计报告.pdf";
  } else if (idx === TOTAL_OBJECTS - 1) {
    filename = "Tail_Final_Backup_Report.pdf";
  } else {
    const word = PREFIXES[idx % PREFIXES.length];
    const ext = EXTENSIONS[idx % EXTENSIONS.length];
    filename = `${seqStr}_${word}_${idx % 997}${ext}`;
  }

  return {
    Key: `org-${orgStr}/dir-${subStr}/${filename}`,
    Size: 1024 + ((idx * 37) % 10_485_760),
    LastModified: baseDate,
    ETag: `"e${seqStr}"`,
  };
}

function createStreamingMockS3Client(totalObjects) {
  const baseDate = new Date("2026-12-13T10:00:00Z");
  let calls = 0;

  return {
    get calls() {
      return calls;
    },
    async send(cmd) {
      calls += 1;
      const input = cmd.input || {};
      const maxKeys = Math.min(1000, input.MaxKeys || 1000);
      const start = input.ContinuationToken ? Number(input.ContinuationToken) : 0;
      const end = Math.min(totalObjects, start + maxKeys);
      const Contents = new Array(end - start);
      for (let i = start; i < end; i++) {
        Contents[i - start] = generateObjectAt(i, baseDate);
      }
      const isTruncated = end < totalObjects;
      return {
        Contents,
        IsTruncated: isTruncated,
        NextContinuationToken: isTruncated ? String(end) : undefined,
      };
    },
  };
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function toMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "garage-webui-924k-bench-"));
  const scope = { clusterId: "bench-million", bucketId: "9".repeat(64) };
  const pool = createQueryWorkerPool();

  console.log(
    `[bench] Starting release benchmark: ${TOTAL_OBJECTS.toLocaleString()} objects across ${TOTAL_DIRS.toLocaleString()} virtual directories...`
  );

  try {
    const startRss = process.memoryUsage().rss;
    let peakRss = startRss;
    const rssSampler = setInterval(() => {
      const r = process.memoryUsage().rss;
      if (r > peakRss) peakRss = r;
    }, 100);
    rssSampler.unref?.();

    // 1. Full streaming SQLite FTS5 index build
    const client = createStreamingMockS3Client(TOTAL_OBJECTS);
    const buildStart = performance.now();
    const buildRes = await buildBucketIndexGeneration(scope, client, {
      bucketName: "backups",
      rootDir: tempDir,
      listRequestsPerSecond: 1_000_000, // unthrottled to measure pure engine build speed
      minFreeBytes: 0,
    });
    const buildMs = performance.now() - buildStart;
    clearInterval(rssSampler);
    const endRss = process.memoryUsage().rss;
    if (endRss > peakRss) peakRss = endRss;

    assert.equal(buildRes.skipped, false);
    assert.equal(buildRes.manifest.indexedObjects, TOTAL_OBJECTS);

    const dbPath = path.join(getBucketIndexDir(scope, tempDir), `${buildRes.manifest.activeGeneration}.sqlite`);
    const dbSizeBytes = fs.statSync(dbPath).size;

    console.log(
      `[bench] 1. Index Build: ${(buildMs / 1000).toFixed(2)}s (${client.calls} S3 pages) | DB Size: ${toMB(dbSizeBytes)} MB | RSS: start=${toMB(startRss)} MB, peak=${toMB(peakRss)} MB (+${toMB(peakRss - startRss)} MB)`
    );

    // Warm up Worker Thread once
    const warmup = await pool.enqueue({
      scope,
      query: "needle_annual_report",
      limit: 100,
      rootDir: tempDir,
      maxShortQueryScanRows: 50_000,
    });
    assert.equal(warmup.ok, true);
    assert.equal(warmup.items.length, 1);

    // 2. Normal filename queries via Worker Thread (20 queries)
    const normalQueries = [
      "needle_annual_report",
      "customer_q4_audit",
      "年度财务审计报告",
      "tail_final_backup",
      "0500000_backup",
      "0812345_backup",
      "invoice_777",
      "ledger_512",
      "snapshot_333",
      "archive_888",
      "0100000_",
      "0250000_",
      "0750000_",
      "0900000_",
      "annual_report_2026",
      "audit_report.xlsx",
      "backup_report.pdf",
      "nonexistent_xyz_999",
      "invoice_101.xlsx",
      "snapshot_996.docx",
    ];
    const normalLatencies = [];
    for (const q of normalQueries) {
      const t0 = performance.now();
      const res = await pool.enqueue({
        scope,
        query: q,
        limit: 100,
        rootDir: tempDir,
        maxShortQueryScanRows: 50_000,
      });
      const dt = performance.now() - t0;
      assert.equal(res.ok, true);
      normalLatencies.push(dt);
    }
    console.log(
      `[bench] 2. Normal Queries (n=${normalLatencies.length}): P50=${percentile(normalLatencies, 50).toFixed(1)}ms | P95=${percentile(normalLatencies, 95).toFixed(1)}ms | Max=${Math.max(...normalLatencies).toFixed(1)}ms`
    );

    // 3. 10-user concurrent queries via Worker Thread (5 rounds x 10 = 50 queries)
    const concurrentLatencies = [];
    for (let round = 0; round < 5; round++) {
      const batch = Array.from({ length: 10 }, (_, u) => {
        const q = normalQueries[(round * 10 + u) % normalQueries.length];
        const t0 = performance.now();
        return pool
          .enqueue(
            {
              scope,
              query: q,
              limit: 100,
              rootDir: tempDir,
              maxShortQueryScanRows: 50_000,
            },
            { timeoutMs: 5000, maxQueue: 16 }
          )
          .then((res) => {
            assert.equal(res.ok, true);
            concurrentLatencies.push(performance.now() - t0);
          });
      });
      await Promise.all(batch);
    }
    console.log(
      `[bench] 3. 10-User Concurrent Queries (n=${concurrentLatencies.length}): P50=${percentile(concurrentLatencies, 50).toFixed(1)}ms | P95=${percentile(concurrentLatencies, 95).toFixed(1)}ms | Max=${Math.max(...concurrentLatencies).toFixed(1)}ms`
    );

    // 4. High-frequency keyword (".pdf" ~185k matches) + very narrow tail Prefix ("org-319/dir-199/")
    //    Measure BOTH query latency AND main-thread event loop lag!
    let maxLoopLagMs = 0;
    let lastTick = performance.now();
    const lagProbe = setInterval(() => {
      const now = performance.now();
      const lag = Math.max(0, now - lastTick - 10);
      if (lag > maxLoopLagMs) maxLoopLagMs = lag;
      lastTick = now;
    }, 10);

    const tPdfGlobal = performance.now();
    const pdfGlobalRes = await pool.enqueue({
      scope,
      query: ".pdf",
      limit: 100,
      rootDir: tempDir,
      maxShortQueryScanRows: 50_000,
    });
    const pdfGlobalMs = performance.now() - tPdfGlobal;
    assert.equal(pdfGlobalRes.ok, true);
    assert.equal(pdfGlobalRes.items.length, 100);

    const tailPrefix = `org-${String(ORGS - 1).padStart(3, "0")}/dir-${String(SUBDIRS_PER_ORG - 1).padStart(3, "0")}/`;
    const tPdfNarrow = performance.now();
    const pdfNarrowRes = await pool.enqueue({
      scope,
      query: ".pdf",
      prefix: tailPrefix,
      limit: 100,
      rootDir: tempDir,
      maxShortQueryScanRows: 50_000,
    });
    const pdfNarrowMs = performance.now() - tPdfNarrow;
    clearInterval(lagProbe);

    assert.equal(pdfNarrowRes.ok, true);
    assert.ok(pdfNarrowRes.items.length >= 1, `Expected tail prefix matches for ${tailPrefix}`);
    assert.ok(
      pdfNarrowRes.items.some((i) => i.Key.endsWith("Tail_Final_Backup_Report.pdf")),
      "Expected tail needle in narrow prefix result"
    );
    console.log(
      `[bench] 4. High-Freq ".pdf": global=${pdfGlobalMs.toFixed(1)}ms | narrow tail prefix (${tailPrefix})=${pdfNarrowMs.toFixed(1)}ms (matches=${pdfNarrowRes.items.length}) | main-thread max event-loop lag=${maxLoopLagMs.toFixed(1)}ms`
    );

    // 5. 100 consecutive rapid cancellations against the real 924k SQLite index Worker Thread
    let abortedCount = 0;
    let completedBeforeAbort = 0;
    for (let i = 0; i < 100; i++) {
      const ac = new AbortController();
      const p = pool
        .enqueue(
          {
            scope,
            query: ".pdf",
            prefix: tailPrefix,
            limit: 100,
            rootDir: tempDir,
            maxShortQueryScanRows: 50_000,
          },
          { signal: ac.signal, timeoutMs: 5000, maxQueue: 16 }
        )
        .then(() => {
          completedBeforeAbort += 1;
        })
        .catch((err) => {
          assert.equal(err.code, "ABORTED");
          abortedCount += 1;
        });

      if (i % 2 === 0) {
        ac.abort();
      } else {
        setTimeout(() => ac.abort(), 1);
      }
      await p;
    }

    // Verify pool stays healthy and never spawned >1 concurrent worker
    const postCancel = await pool.enqueue({
      scope,
      query: "needle_annual_report",
      limit: 100,
      rootDir: tempDir,
      maxShortQueryScanRows: 50_000,
    });
    assert.equal(postCancel.ok, true);
    assert.equal(postCancel.items.length, 1);

    const stats = pool.getStats();
    assert.ok(
      stats.maxConcurrentWorkers <= 1,
      `Expected maxConcurrentWorkers <= 1, got ${stats.maxConcurrentWorkers}`
    );
    console.log(
      `[bench] 5. 100 Rapid Cancels: aborted=${abortedCount}, fastCompleted=${completedBeforeAbort} | maxConcurrentWorkers=${stats.maxConcurrentWorkers}, liveWorkers=${stats.liveWorkers}, totalSpawns=${stats.spawnCount}`
    );

    console.log("\n=== 924K RELEASE BENCHMARK PASSED ===");
  } finally {
    await pool.shutdown();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[bench] FAILED:", err);
  process.exit(1);
});
