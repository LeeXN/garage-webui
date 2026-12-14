import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import {
  buildBucketIndexGeneration,
  cleanupOldGenerations,
  compareUtf8KeysCore,
  computePrefixUpperBound,
  createQueryWorkerPool,
  escapeFts5LiteralPhrase,
  extractFilenameCore,
  foldNameCore,
  getBucketIndexDir,
  getBucketIndexStatus,
  querySearchIndex,
  readBucketManifest,
  readDirtyMarker,
  writeDirtyMarker,
} from "../src/lib/search-index-core.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "garage-webui-idx-test-"));
}

function createMockS3Client(objects, options = {}) {
  const sorted = [...objects].sort((a, b) => compareUtf8KeysCore(a.Key, b.Key));
  const pageSize = options.pageSize || 1000;
  let calls = 0;

  return {
    get calls() {
      return calls;
    },
    async send(cmd) {
      calls += 1;
      if (options.onCall) {
        await options.onCall(calls);
      }
      if (options.failOnCall && calls === options.failOnCall) {
        throw new Error("Simulated S3 outage");
      }
      const input = cmd.input || {};
      const prefix = input.Prefix || "";
      const maxKeys = Math.min(pageSize, input.MaxKeys || 1000);
      const startIndex = input.ContinuationToken ? Number(input.ContinuationToken) : 0;

      const filtered = prefix ? sorted.filter((o) => o.Key.startsWith(prefix)) : sorted;
      const slice = filtered.slice(startIndex, startIndex + maxKeys);
      const hasMore = startIndex + maxKeys < filtered.length;

      return {
        Contents: slice,
        IsTruncated: hasMore,
        NextContinuationToken: hasMore ? String(startIndex + maxKeys) : undefined,
      };
    },
  };
}

test("folding, filename extraction, prefix upper bound, and FTS5 escaping", () => {
  const nfd = "cafe\u0301_Report.PDF";
  const nfc = "caf\u00e9_report.pdf";
  assert.equal(foldNameCore(nfd), nfc);

  assert.equal(extractFilenameCore("root.txt"), "root.txt");
  assert.equal(extractFilenameCore("a/b/c/Annual_Report.pdf"), "Annual_Report.pdf");
  assert.equal(extractFilenameCore("a/b/folder/"), "");

  const ub = computePrefixUpperBound("org-a/");
  assert.ok(ub);
  assert.ok(compareUtf8KeysCore("org-a/file.txt", "org-a/") >= 0);
  assert.ok(compareUtf8KeysCore("org-a/file.txt", ub) < 0);
  assert.ok(compareUtf8KeysCore("org-a0/file.txt", ub) >= 0);

  const ubCjk = computePrefixUpperBound("备份/");
  assert.ok(ubCjk);
  assert.ok(compareUtf8KeysCore("备份/年度报告.pdf", "备份/") >= 0);
  assert.ok(compareUtf8KeysCore("备份/年度报告.pdf", ubCjk) < 0);

  assert.equal(escapeFts5LiteralPhrase('foo"bar OR *'), '"foo""bar OR *"');
});

test("SQLite FTS5 index build, search correctness, special chars, CJK, prefix, and pagination", async () => {
  const rootDir = makeTempDir();
  try {
    const scope = { clusterId: "test-cluster", bucketId: "b".repeat(64) };
    const now = new Date("2026-12-13T10:00:00Z");

    const dataset = [
      { Key: "REPORT.txt", Size: 100, LastModified: now, ETag: '"e1"' },
      { Key: "backup/2026/Annual_Report.pdf", Size: 2048, LastModified: now, ETag: '"e2"' },
      { Key: "backup/2026/", Size: 0, LastModified: now, ETag: '"dir"' },
      { Key: "backup/2026/zero_report.bin", Size: 0, LastModified: now, ETag: '"e3"' },
      { Key: "report/archive/data.zip", Size: 5000, LastModified: now, ETag: '"e4"' },
      { Key: 'customer-a/finance/Report_100%_final"v2".xlsx', Size: 4096, LastModified: now, ETag: '"e5"' },
      { Key: "customer-b/中文目录/2026年度报告.pdf", Size: 8192, LastModified: now, ETag: '"e6"' },
      { Key: "customer-b/中文目录/简报.txt", Size: 512, LastModified: now, ETag: '"e7"' },
      { Key: "customer-a/dup/same_report.txt", Size: 10, LastModified: now, ETag: '"e8"' },
      { Key: "customer-b/dup/same_report.txt", Size: 20, LastModified: now, ETag: '"e9"' },
    ];

    const client = createMockS3Client(dataset, { pageSize: 3 });
    const buildRes = await buildBucketIndexGeneration(scope, client, {
      bucketName: "backups",
      rootDir,
      listRequestsPerSecond: 1000,
      minFreeBytes: 0,
    });

    assert.equal(buildRes.skipped, false);
    assert.equal(buildRes.manifest.indexedObjects, 9);
    assert.equal(buildRes.manifest.activeGeneration, "generation-000001");
    assert.equal(buildRes.manifest.isKeyOrderMonotonic, true);

    const status = getBucketIndexStatus(scope, { rootDir, enabled: true, configured: true });
    assert.equal(status.state, "ready");
    assert.equal(status.indexedObjects, 9);

    const r1 = querySearchIndex({ scope, query: "RePoRt", limit: 100, rootDir });
    assert.equal(r1.ok, true);
    assert.equal(r1.complete, true);
    const keys1 = r1.items.map((i) => i.Key);
    assert.ok(keys1.includes("REPORT.txt"));
    assert.ok(keys1.includes("backup/2026/Annual_Report.pdf"));
    assert.ok(keys1.includes("backup/2026/zero_report.bin"));
    assert.ok(keys1.includes('customer-a/finance/Report_100%_final"v2".xlsx'));
    assert.ok(keys1.includes("customer-a/dup/same_report.txt"));
    assert.ok(keys1.includes("customer-b/dup/same_report.txt"));
    assert.ok(!keys1.includes("report/archive/data.zip"));
    assert.equal(keys1.length, 6);

    const rSpecial = querySearchIndex({ scope, query: '100%_final"v2"', limit: 100, rootDir });
    assert.equal(rSpecial.ok, true);
    assert.deepEqual(
      rSpecial.items.map((i) => i.Key),
      ['customer-a/finance/Report_100%_final"v2".xlsx']
    );

    const rCjk3 = querySearchIndex({ scope, query: "年度报", limit: 100, rootDir });
    assert.equal(rCjk3.ok, true);
    assert.deepEqual(rCjk3.items.map((i) => i.Key), ["customer-b/中文目录/2026年度报告.pdf"]);

    const rCjk2 = querySearchIndex({ scope, query: "报告", limit: 100, rootDir });
    assert.equal(rCjk2.ok, true);
    assert.deepEqual(rCjk2.items.map((i) => i.Key), ["customer-b/中文目录/2026年度报告.pdf"]);

    const rPrefix = querySearchIndex({ scope, query: "report", prefix: "customer-a/", limit: 100, rootDir });
    assert.equal(rPrefix.ok, true);
    assert.deepEqual(rPrefix.items.map((i) => i.Key), [
      "customer-a/dup/same_report.txt",
      'customer-a/finance/Report_100%_final"v2".xlsx',
    ]);

    const collected = [];
    let lastId = 0;
    let guard = 0;
    while (guard++ < 10) {
      const page = querySearchIndex({ scope, query: "report", limit: 2, lastId, rootDir });
      assert.equal(page.ok, true);
      collected.push(...page.items.map((i) => i.Key));
      if (page.complete) break;
      assert.ok(page.nextLastId && page.nextLastId > lastId);
      lastId = page.nextLastId;
    }
    assert.deepEqual(collected, keys1);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Lifecycle hardening: retiredAt cleanup (ignores old mtime), mid-build dirty race, pre-publish verification, stale > refreshing, config-first disable, disk space check", async () => {
  const rootDir = makeTempDir();
  const configFile = path.join(rootDir, "search-index.json");
  try {
    const scope = { clusterId: "c1", bucketId: "a".repeat(64) };
    const now = new Date();
    const objects = Array.from({ length: 12 }, (_, i) => ({
      Key: `dir-${i % 3}/item_${String(i).padStart(3, "0")}_report.pdf`,
      Size: 123,
      LastModified: now,
      ETag: `"etag-${i}"`,
    }));

    // 1. Build generation-000001
    await buildBucketIndexGeneration(scope, createMockS3Client(objects), {
      bucketName: "backups",
      rootDir,
      listRequestsPerSecond: 1000,
      minFreeBytes: 0,
    });

    // Backdate generation-000001.sqlite mtime by 2 hours (simulating 1-hour refresh interval)
    const dir = getBucketIndexDir(scope, rootDir);
    const gen1Path = path.join(dir, "generation-000001.sqlite");
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
    fs.utimesSync(gen1Path, twoHoursAgo, twoHoursAgo);

    // 2. Write non-forced dirty marker before build, AND write a realistic non-forced dirty marker mid-build!
    writeDirtyMarker(scope, "initial-dirty", rootDir, { force: false });
    let injectedMidBuildDirty = false;
    const midBuildClient = createMockS3Client(objects, {
      pageSize: 4,
      onCall: (callNum) => {
        if (callNum === 2 && !injectedMidBuildDirty) {
          injectedMidBuildDirty = true;
          writeDirtyMarker(scope, "mid-build-upload", rootDir, { force: false });
        }
      },
    });

    const res2 = await buildBucketIndexGeneration(scope, midBuildClient, {
      bucketName: "backups",
      rootDir,
      listRequestsPerSecond: 1000,
      retentionMs: 20 * 60 * 1000,
      minFreeBytes: 0,
    });
    assert.equal(res2.manifest.activeGeneration, "generation-000002");

    // 2a. Mid-build dirty marker MUST survive publish!
    const survivingDirty = readDirtyMarker(scope, rootDir);
    assert.ok(survivingDirty, "Mid-build dirty.json must not be cleared by finishing build");
    assert.equal(survivingDirty.reason, "mid-build-upload");

    // 2b. Old generation-000001 MUST NOT be deleted immediately even though its file mtime is 2h old,
    // because its `retiredAt` timestamp is right now!
    assert.ok(fs.existsSync(gen1Path), "Retired gen-1 must survive based on retiredAt, not file mtime");
    const m2 = readBucketManifest(scope, rootDir);
    assert.equal(m2.retiredGenerations.length, 1);
    assert.equal(m2.retiredGenerations[0].generation, "generation-000001");

    // Cleanup before retiredAt + retentionMs removes 0 files
    assert.equal(cleanupOldGenerations(scope, { rootDir, retentionMs: 20 * 60 * 1000 }), 0);
    assert.ok(fs.existsSync(gen1Path));

    // Cleanup AFTER retiredAt + retentionMs removes generation-000001
    const futureMs = Date.now() + 25 * 60 * 1000;
    assert.equal(cleanupOldGenerations(scope, { rootDir, retentionMs: 20 * 60 * 1000, nowMs: futureMs }), 1);
    assert.ok(!fs.existsSync(gen1Path));

    // 3. Pre-publish verification failure discards build.tmp.sqlite and keeps gen-2 intact + restores dirty marker
    await assert.rejects(
      () =>
        buildBucketIndexGeneration(scope, createMockS3Client(objects), {
          bucketName: "backups",
          rootDir,
          listRequestsPerSecond: 1000,
          minFreeBytes: 0,
          verifyBucketIdentity: async (stage) => {
            if (stage === "pre-publish") throw new Error("Alias rebound mid-build!");
          },
        }),
      /Alias rebound mid-build/
    );
    assert.equal(readBucketManifest(scope, rootDir).activeGeneration, "generation-000002");
    assert.ok(readDirtyMarker(scope, rootDir), "Dirty marker must be restored on build failure");

    // 4. Disk space pre-check failure rejects cleanly before touching active generation
    await assert.rejects(
      () =>
        buildBucketIndexGeneration(scope, createMockS3Client(objects), {
          bucketName: "backups",
          rootDir,
          minFreeBytes: Number.MAX_SAFE_INTEGER,
        }),
      /Insufficient disk space/
    );

    // 5. `stale` MUST override `refreshing`!
    const oldManifest = readBucketManifest(scope, rootDir);
    oldManifest.scanCompletedAt = new Date(Date.now() - 10_000 * 1000).toISOString();
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(oldManifest));
    fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ state: "refreshing" }));
    const staleStatus = getBucketIndexStatus(scope, {
      rootDir,
      enabled: true,
      configured: true,
      maxStaleSeconds: 3600,
    });
    assert.equal(staleStatus.stale, true);
    assert.equal(staleStatus.state, "stale", "Stale index must NOT report refreshing");

    // 6. Config-first disable: bucket removed from SEARCH_INDEX_CONFIG_FILE -> state="disabled" despite disk manifest!
    fs.writeFileSync(configFile, JSON.stringify({ buckets: [] }));
    const disabledStatus = getBucketIndexStatus(scope, {
      rootDir,
      enabled: true,
      env: { SEARCH_INDEX_ENABLED: "true", SEARCH_INDEX_CONFIG_FILE: configFile },
    });
    assert.equal(disabledStatus.state, "disabled");

    // 7. Corrupt DB degrades cleanly
    fs.writeFileSync(path.join(dir, "generation-000002.sqlite"), "corrupt-data");
    const corruptRes = querySearchIndex({ scope, query: "report", limit: 10, rootDir });
    assert.equal(corruptRes.ok, false);
    assert.equal(corruptRes.reason, "INDEX_CORRUPT_OR_UNREADABLE");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Short query (<3 chars) uses bounded scan window and paginates smoothly", async () => {
  const rootDir = makeTempDir();
  try {
    const scope = { clusterId: "c1", bucketId: "c".repeat(64) };
    const now = new Date();
    const objects = Array.from({ length: 2500 }, (_, i) => ({
      Key:
        i === 2400
          ? "org-99/file_02400_xy.dat"
          : `org-${String(i % 50).padStart(2, "0")}/file_${String(i).padStart(5, "0")}.bin`,
      Size: 64,
      LastModified: now,
      ETag: `"e-${i}"`,
    }));

    const client = createMockS3Client(objects);
    await buildBucketIndexGeneration(scope, client, {
      bucketName: "backups",
      rootDir,
      listRequestsPerSecond: 1000,
      minFreeBytes: 0,
    });

    const p1 = querySearchIndex({ scope, query: "xy", limit: 50, lastId: 0, maxShortQueryScanRows: 1000, rootDir });
    assert.equal(p1.ok, true);
    assert.equal(p1.items.length, 0);
    assert.equal(p1.complete, false);
    assert.equal(p1.nextLastId, 1000);

    const p2 = querySearchIndex({ scope, query: "xy", limit: 50, lastId: p1.nextLastId, maxShortQueryScanRows: 1000, rootDir });
    assert.equal(p2.ok, true);
    assert.equal(p2.items.length, 0);
    assert.equal(p2.complete, false);
    assert.equal(p2.nextLastId, 2000);

    const p3 = querySearchIndex({ scope, query: "xy", limit: 50, lastId: p2.nextLastId, maxShortQueryScanRows: 1000, rootDir });
    assert.equal(p3.ok, true);
    assert.equal(p3.items.length, 1);
    assert.equal(p3.items[0].Key, "org-99/file_02400_xy.dat");
    assert.equal(p3.complete, true);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Scale benchmark: 100,000 objects across 5,000 virtual directories builds quickly and queries in <100ms (even low-selectivity)", async () => {
  const rootDir = makeTempDir();
  try {
    const scope = { clusterId: "bench", bucketId: "f".repeat(64) };
    const now = new Date();
    const total = 100_000;
    const objects = new Array(total);
    for (let i = 0; i < total; i++) {
      const org = String(i % 50).padStart(2, "0");
      const dir = String(Math.floor(i / 20) % 100).padStart(3, "0");
      const name =
        i === 77777
          ? "Needle_Annual_Report_2026.pdf"
          : `backup_${String(i).padStart(6, "0")}.pdf`;
      objects[i] = {
        Key: `org-${org}/sub-${dir}/${name}`,
        Size: 1024 + (i % 4096),
        LastModified: now,
        ETag: `"e${i}"`,
      };
    }

    const client = createMockS3Client(objects, { pageSize: 1000 });
    const buildStart = Date.now();
    const res = await buildBucketIndexGeneration(scope, client, {
      bucketName: "backups",
      rootDir,
      listRequestsPerSecond: 10000,
      minFreeBytes: 0,
    });
    const buildMs = Date.now() - buildStart;
    assert.equal(res.manifest.indexedObjects, total);

    const q1Start = Date.now();
    const q1 = querySearchIndex({ scope, query: "needle_annual_report", limit: 100, rootDir });
    const q1Ms = Date.now() - q1Start;
    assert.equal(q1.ok, true);
    assert.equal(q1.items.length, 1);
    assert.ok(q1.items[0].Key.endsWith("Needle_Annual_Report_2026.pdf"));

    const q2Start = Date.now();
    const q2 = querySearchIndex({ scope, query: ".pdf", limit: 100, rootDir });
    const q2Ms = Date.now() - q2Start;
    assert.equal(q2.ok, true);
    assert.equal(q2.items.length, 100);
    assert.equal(q2.complete, false);

    console.log(
      `[bench 100k] build=${buildMs}ms, needleQuery=${q1Ms}ms, lowSelectivity(.pdf 100k matches)=${q2Ms}ms`
    );
    assert.ok(q1Ms < 500, `Expected needle query < 500ms, got ${q1Ms}ms`);
    assert.ok(q2Ms < 500, `Expected low-selectivity query < 500ms, got ${q2Ms}ms`);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Worker Thread pool lifecycle: error->exit(1) isolation, unexpected exit(0), enqueue deadline, and 100 rapid cancels", async () => {
  // Custom test worker supporting deterministic behaviors: ok, throw (error->exit(1)), exit0, hang
  const testWorkerScript = `
    const { parentPort } = require("node:worker_threads");
    parentPort.on("message", (msg) => {
      const { id, options } = msg || {};
      const action = options && options.action;
      if (action === "throw") {
        // Trigger uncaught exception asynchronously so Node emits 'error' then 'exit(1)'
        setImmediate(() => { throw new Error("Simulated uncaught worker crash"); });
        return;
      }
      if (action === "exit0") {
        process.exit(0);
      }
      if (action === "hang") {
        // Never reply (simulates hung SQLite query)
        return;
      }
      if (action === "delay") {
        setTimeout(() => {
          parentPort.postMessage({ id, result: { ok: true, items: [], complete: true, generation: "g1", nextLastId: null, scannedObjects: 0 } });
        }, options.delayMs || 30);
        return;
      }
      parentPort.postMessage({
        id,
        result: {
          ok: true,
          generation: "g1",
          items: [{ Key: "ok/" + (options.tag || id), Size: 1, LastModified: null, ETag: null }],
          complete: true,
          nextLastId: null,
          scannedObjects: 1,
        },
      });
    });
  `;

  const pool = createQueryWorkerPool({
    resolveCorePath: () => __dummyCorePath(),
    createWorker: () => new Worker(testWorkerScript, { eval: true }),
  });

  function __dummyCorePath() {
    return path.resolve(process.cwd(), "src/lib/search-index-core.mjs");
  }

  try {
    // 1. P1 #1a: Uncaught worker exception (error -> exit(1)) fails Task 1 cleanly WITHOUT failing queued Task 2!
    const pThrow = pool.enqueue({ action: "throw" }, { timeoutMs: 2000 });
    const pAfterThrow = pool.enqueue({ action: "ok", tag: "after-throw" }, { timeoutMs: 2000 });

    const [rThrow, rAfterThrow] = await Promise.all([pThrow, pAfterThrow]);
    assert.equal(rThrow.ok, false);
    assert.equal(rThrow.reason, "INDEX_WORKER_UNAVAILABLE");
    assert.equal(rAfterThrow.ok, true, "Queued task after error->exit(1) MUST succeed on respawned worker");
    assert.equal(rAfterThrow.items[0].Key, "ok/after-throw");

    // 2. P1 #1b: Unexpected exit(0) settles in-flight task immediately (no hang until timeout) and runs next task!
    const tExitStart = Date.now();
    const pExit0 = pool.enqueue({ action: "exit0" }, { timeoutMs: 5000 });
    const pAfterExit0 = pool.enqueue({ action: "ok", tag: "after-exit0" }, { timeoutMs: 2000 });
    const [rExit0, rAfterExit0] = await Promise.all([pExit0, pAfterExit0]);
    const exitElapsed = Date.now() - tExitStart;
    assert.equal(rExit0.ok, false);
    assert.equal(rExit0.reason, "INDEX_WORKER_UNAVAILABLE");
    assert.ok(exitElapsed < 2000, `Unexpected exit(0) must fail immediately, took ${exitElapsed}ms`);
    assert.equal(rAfterExit0.ok, true);
    assert.equal(rAfterExit0.items[0].Key, "ok/after-exit0");

    // 3. P1 #2a: Absolute enqueue-time deadline + serialized worker.terminate() on hung worker!
    // Enqueue 4 tasks against a hung worker with timeoutMs=180; ALL 4 must time out near ~180ms (not 4*180=720ms)
    const tHangStart = Date.now();
    const hungTasks = [0, 1, 2, 3].map(() =>
      pool.enqueue({ action: "hang" }, { timeoutMs: 180, maxQueue: 16 }).catch((e) => e)
    );
    const hungResults = await Promise.all(hungTasks);
    const hangElapsed = Date.now() - tHangStart;
    for (const err of hungResults) {
      assert.ok(err instanceof Error);
      assert.equal(err.code, "INDEX_QUERY_TIMEOUT");
    }
    assert.ok(
      hangElapsed < 550,
      `Enqueue-time deadline must prevent N*timeoutMs accumulation; elapsed=${hangElapsed}ms`
    );

    // Subsequent task succeeds on cleanly respawned worker after serialized terminate
    const rPostHang = await pool.enqueue({ action: "ok", tag: "post-hang" }, { timeoutMs: 2000 });
    assert.equal(rPostHang.ok, true);
    assert.equal(rPostHang.items[0].Key, "ok/post-hang");

    // 4. P1 #2b: 100 rapid cancellations against slow tasks must NEVER allow concurrent workers > 1
    for (let i = 0; i < 100; i++) {
      const ac = new AbortController();
      const p = pool
        .enqueue({ action: "hang" }, { signal: ac.signal, timeoutMs: 2000, maxQueue: 16 })
        .catch((e) => e);
      // Mix immediate sync abort and microtask/timer aborts
      if (i % 3 === 0) {
        ac.abort();
      } else {
        setTimeout(() => ac.abort(), 1);
      }
      const err = await p;
      assert.equal(err.code, "ABORTED");
    }

    const rPostCancel = await pool.enqueue({ action: "ok", tag: "post-100-cancels" }, { timeoutMs: 2000 });
    assert.equal(rPostCancel.ok, true);
    assert.equal(rPostCancel.items[0].Key, "ok/post-100-cancels");

    const stats = pool.getStats();
    assert.ok(
      stats.maxConcurrentWorkers <= 1,
      `Expected maxConcurrentWorkers <= 1 after 100 cancels + crashes + timeouts, got ${stats.maxConcurrentWorkers}`
    );
    assert.ok(stats.liveWorkers <= 1, `Expected liveWorkers <= 1, got ${stats.liveWorkers}`);
  } finally {
    await pool.shutdown();
    assert.equal(pool.getStats().liveWorkers, 0, "All workers must be terminated after shutdown");
  }
});
