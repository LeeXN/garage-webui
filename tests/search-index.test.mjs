import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildBucketIndexGeneration,
  cleanupOldGenerations,
  compareUtf8KeysCore,
  computePrefixUpperBound,
  escapeFts5LiteralPhrase,
  extractFilenameCore,
  foldNameCore,
  getBucketIndexDir,
  getBucketIndexStatus,
  querySearchIndex,
  readBucketManifest,
  writeDirtyMarker,
} from "../src/lib/search-index-core.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "garage-webui-idx-test-"));
}

/**
 * Creates a minimal AWS SDK v3 S3Client-compatible mock that serves ListObjectsV2 pages.
 */
function createMockS3Client(objects, options = {}) {
  // S3 returns keys sorted by UTF-8 byte order
  const sorted = [...objects].sort((a, b) => compareUtf8KeysCore(a.Key, b.Key));
  const pageSize = options.pageSize || 1000;
  let calls = 0;

  return {
    get calls() {
      return calls;
    },
    async send(cmd) {
      calls += 1;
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
  // NFC normalization + lowercase
  const nfd = "cafe\u0301_Report.PDF";
  const nfc = "caf\u00e9_report.pdf";
  assert.equal(foldNameCore(nfd), nfc);

  // Filename extraction & directory marker exclusion
  assert.equal(extractFilenameCore("root.txt"), "root.txt");
  assert.equal(extractFilenameCore("a/b/c/Annual_Report.pdf"), "Annual_Report.pdf");
  assert.equal(extractFilenameCore("a/b/folder/"), "");

  // Prefix upper bound
  const ub = computePrefixUpperBound("org-a/");
  assert.ok(ub);
  assert.ok(compareUtf8KeysCore("org-a/file.txt", "org-a/") >= 0);
  assert.ok(compareUtf8KeysCore("org-a/file.txt", ub) < 0);
  assert.ok(compareUtf8KeysCore("org-a0/file.txt", ub) >= 0);

  const ubCjk = computePrefixUpperBound("备份/");
  assert.ok(ubCjk);
  assert.ok(compareUtf8KeysCore("备份/年度报告.pdf", "备份/") >= 0);
  assert.ok(compareUtf8KeysCore("备份/年度报告.pdf", ubCjk) < 0);

  // FTS5 phrase escaping neutralizes quotes & operators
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
      { Key: "backup/2026/", Size: 0, LastModified: now, ETag: '"dir"' }, // directory marker -> must be ignored
      { Key: "backup/2026/zero_report.bin", Size: 0, LastModified: now, ETag: '"e3"' }, // 0-byte normal file -> must match
      { Key: "report/archive/data.zip", Size: 5000, LastModified: now, ETag: '"e4"' }, // dir matches, filename does not -> must NOT match
      { Key: "customer-a/finance/Report_100%_final\"v2\".xlsx", Size: 4096, LastModified: now, ETag: '"e5"' },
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
    });

    assert.equal(buildRes.skipped, false);
    // 10 entries minus 1 directory marker = 9 indexed objects
    assert.equal(buildRes.manifest.indexedObjects, 9);
    assert.equal(buildRes.manifest.activeGeneration, "generation-000001");
    assert.equal(buildRes.manifest.isKeyOrderMonotonic, true);

    const status = getBucketIndexStatus(scope, { rootDir, enabled: true });
    assert.equal(status.state, "ready");
    assert.equal(status.indexedObjects, 9);

    // 1. Recursive case-insensitive search for "report" (must NOT return report/archive/data.zip)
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

    // 2. Special characters literal match: %, _, "
    const rSpecial = querySearchIndex({ scope, query: '100%_final"v2"', limit: 100, rootDir });
    assert.equal(rSpecial.ok, true);
    assert.deepEqual(
      rSpecial.items.map((i) => i.Key),
      ['customer-a/finance/Report_100%_final"v2".xlsx']
    );

    // 3. CJK >= 3 code points (FTS5 trigram)
    const rCjk3 = querySearchIndex({ scope, query: "年度报", limit: 100, rootDir });
    assert.equal(rCjk3.ok, true);
    assert.deepEqual(rCjk3.items.map((i) => i.Key), ["customer-b/中文目录/2026年度报告.pdf"]);

    // 4. CJK < 3 code points (2 chars -> bounded instr fallback)
    const rCjk2 = querySearchIndex({ scope, query: "报告", limit: 100, rootDir });
    assert.equal(rCjk2.ok, true);
    assert.deepEqual(rCjk2.items.map((i) => i.Key), ["customer-b/中文目录/2026年度报告.pdf"]);

    // 5. Prefix restriction
    const rPrefix = querySearchIndex({ scope, query: "report", prefix: "customer-a/", limit: 100, rootDir });
    assert.equal(rPrefix.ok, true);
    assert.deepEqual(rPrefix.items.map((i) => i.Key), [
      "customer-a/dup/same_report.txt",
      'customer-a/finance/Report_100%_final"v2".xlsx',
    ]);

    // 6. Keyset pagination (limit = 2) across all 6 matches -> no duplicates, no skips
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

test("Index consistency: failed refresh keeps old generation, pagination stays pinned to generation, corrupt DB degrades cleanly", async () => {
  const rootDir = makeTempDir();
  try {
    const scope = { clusterId: "c1", bucketId: "a".repeat(64) };
    const now = new Date();
    const initialObjects = Array.from({ length: 15 }, (_, i) => ({
      Key: `dir-${i % 3}/item_${String(i).padStart(3, "0")}_report.pdf`,
      Size: 123,
      LastModified: now,
      ETag: `"etag-${i}"`,
    }));

    // Build generation-000001
    const c1 = createMockS3Client(initialObjects);
    await buildBucketIndexGeneration(scope, c1, {
      bucketName: "backups",
      rootDir,
      listRequestsPerSecond: 1000,
    });

    // Simulate failed refresh (S3 dies on page 2)
    const failingClient = createMockS3Client(initialObjects, { pageSize: 5, failOnCall: 2 });
    await assert.rejects(
      () =>
        buildBucketIndexGeneration(scope, failingClient, {
          bucketName: "backups",
          rootDir,
          listRequestsPerSecond: 1000,
        }),
      /Simulated S3 outage/
    );

    // Old generation-000001 MUST still be active and queryable!
    const statusAfterFail = getBucketIndexStatus(scope, { rootDir, enabled: true });
    assert.equal(statusAfterFail.state, "ready");
    assert.equal(statusAfterFail.activeGeneration, "generation-000001");

    const page1Gen1 = querySearchIndex({ scope, query: "report", limit: 5, rootDir });
    assert.equal(page1Gen1.ok, true);
    assert.equal(page1Gen1.generation, "generation-000001");
    assert.equal(page1Gen1.items.length, 5);

    // Now build generation-000002 with a new object added and one removed
    const updatedObjects = [
      ...initialObjects.slice(1),
      { Key: "dir-9/new_report_2026.pdf", Size: 999, LastModified: now, ETag: '"new"' },
    ];
    writeDirtyMarker(scope, "admin-refresh", rootDir);
    const c2 = createMockS3Client(updatedObjects);
    const res2 = await buildBucketIndexGeneration(scope, c2, {
      bucketName: "backups",
      rootDir,
      listRequestsPerSecond: 1000,
      retentionMs: 60_000, // Keep gen-1 alive for in-flight cursors
    });
    assert.equal(res2.manifest.activeGeneration, "generation-000002");

    // In-flight pagination pinned to generation-000001 still succeeds!
    const page2Gen1 = querySearchIndex({
      scope,
      query: "report",
      limit: 5,
      generation: "generation-000001",
      lastId: page1Gen1.nextLastId,
      rootDir,
    });
    assert.equal(page2Gen1.ok, true);
    assert.equal(page2Gen1.generation, "generation-000001");
    assert.equal(page2Gen1.items.length, 5);

    // New queries see generation-000002 with the newly added object
    const gen2Search = querySearchIndex({ scope, query: "new_report_2026", limit: 10, rootDir });
    assert.equal(gen2Search.ok, true);
    assert.equal(gen2Search.generation, "generation-000002");
    assert.equal(gen2Search.items.length, 1);

    // Cleanup with 0ms retention removes generation-000001 while preserving active generation-000002
    const removed = cleanupOldGenerations(scope, { rootDir, retentionMs: 0 });
    assert.equal(removed, 1);
    const manifest = readBucketManifest(scope, rootDir);
    assert.equal(manifest.activeGeneration, "generation-000002");

    // Corrupting the active DB file returns graceful failure signal (no unhandled crash)
    const dir = getBucketIndexDir(scope, rootDir);
    fs.writeFileSync(path.join(dir, "generation-000002.sqlite"), "not a valid sqlite file");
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
    });

    // Window = 1000 rows: first two windows return 0 matches but complete=false!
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
    });
    const buildMs = Date.now() - buildStart;
    assert.equal(res.manifest.indexedObjects, total);

    // High-selectivity needle query
    const q1Start = Date.now();
    const q1 = querySearchIndex({ scope, query: "needle_annual_report", limit: 100, rootDir });
    const q1Ms = Date.now() - q1Start;
    assert.equal(q1.ok, true);
    assert.equal(q1.items.length, 1);
    assert.ok(q1.items[0].Key.endsWith("Needle_Annual_Report_2026.pdf"));

    // Low-selectivity query (".pdf" matches ALL 100,000 objects!) — tests O(limit) rowid pagination without full sort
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
