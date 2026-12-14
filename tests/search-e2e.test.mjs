import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  compareUtf8KeysCore,
  querySearchIndex,
  readBucketManifest,
  readDirtyMarker,
  writeDirtyMarker,
} from "../src/lib/search-index-core.mjs";
import { evaluateRebuildDecision } from "../scripts/index-worker.mjs";

const execFileAsync = promisify(execFile);

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function startLocalGarageServers({ bucket, bucketId, objects, accessKeyId, adminToken }) {
  const sorted = [...objects].sort((a, b) => compareUtf8KeysCore(a.Key, b.Key));
  let currentResolvedBucketId = bucketId;
  let extraReadableBuckets = [];
  let targetPermissions = { read: true, write: false, owner: false };

  const adminServer = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${adminToken}`) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "Forbidden" }));
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/v2/GetKeyInfo" && url.searchParams.get("id") === accessKeyId) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          accessKeyId,
          buckets: [
            {
              id: currentResolvedBucketId,
              globalAliases: [bucket],
              localAliases: [],
              permissions: targetPermissions,
            },
            ...extraReadableBuckets,
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const s3Server = http.createServer((req, res) => {
    const auth = req.headers.authorization || "";
    if (!auth.includes(accessKeyId)) {
      res.writeHead(403, { "Content-Type": "application/xml" });
      res.end("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>");
      return;
    }

    const url = new URL(req.url, "http://127.0.0.1");
    const pathParts = url.pathname.replace(/^\/+/, "").split("/");
    const reqBucket = decodeURIComponent(pathParts[0] || "");
    if (reqBucket !== bucket) {
      res.writeHead(404, { "Content-Type": "application/xml" });
      res.end("<Error><Code>NoSuchBucket</Code><Message>No Such Bucket</Message></Error>");
      return;
    }

    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") || "";
      const maxKeys = Math.min(1000, Number(url.searchParams.get("max-keys") || 1000));
      const token = url.searchParams.get("continuation-token");
      const startIndex = token ? Number(token) : 0;

      const filtered = prefix ? sorted.filter((o) => o.Key.startsWith(prefix)) : sorted;
      const slice = filtered.slice(startIndex, startIndex + maxKeys);
      const isTruncated = startIndex + maxKeys < filtered.length;
      const nextToken = isTruncated ? String(startIndex + maxKeys) : "";

      const contentsXml = slice
        .map(
          (o) =>
            `<Contents><Key>${xmlEscape(o.Key)}</Key><LastModified>${o.LastModified.toISOString()}</LastModified><ETag>${xmlEscape(o.ETag)}</ETag><Size>${o.Size}</Size></Contents>`
        )
        .join("");

      const body = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>${xmlEscape(bucket)}</Name>
  <Prefix>${xmlEscape(prefix)}</Prefix>
  <KeyCount>${slice.length}</KeyCount>
  <MaxKeys>${maxKeys}</MaxKeys>
  <IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>
  ${isTruncated ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : ""}
  ${contentsXml}
</ListBucketResult>`;
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(body);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await Promise.all([
    new Promise((resolve) => adminServer.listen(0, "127.0.0.1", resolve)),
    new Promise((resolve) => s3Server.listen(0, "127.0.0.1", resolve)),
  ]);

  return {
    adminEndpoint: `http://127.0.0.1:${adminServer.address().port}`,
    s3Endpoint: `http://127.0.0.1:${s3Server.address().port}`,
    setResolvedBucketId: (id) => {
      currentResolvedBucketId = id;
    },
    setExtraReadableBuckets: (list) => {
      extraReadableBuckets = list;
    },
    setTargetPermissions: (perms) => {
      targetPermissions = perms;
    },
    close: async () => {
      await Promise.all([
        new Promise((resolve) => adminServer.close(resolve)),
        new Promise((resolve) => s3Server.close(resolve)),
      ]);
    },
  };
}

test("Standalone index-worker enforces P0 single-bucket key, rejects endpoint override & mismatch, and builds FTS5 index", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "garage-webui-worker-e2e-"));
  const indexDir = path.join(tempDir, "index");
  const configFile = path.join(tempDir, "search-index.json");
  const bucketId = "1234567890abcdef".repeat(4);
  const wrongBucketId = "fedcba0987654321".repeat(4);
  const accessKeyId = "GKtestreadonly0000000001";
  const secretAccessKey = "0123456789abcdef".repeat(4);
  const adminToken = "worker-test-admin-token";
  const now = new Date("2026-12-13T12:00:00Z");

  const objects = [];
  for (let i = 0; i < 1350; i++) {
    const folder = `org-${i % 10}/year-2026/`;
    const file =
      i === 1234
        ? "Customer_Quarterly_Report.pdf"
        : `archive_${String(i).padStart(4, "0")}.tar.gz`;
    objects.push({
      Key: folder + file,
      Size: 2048 + i,
      LastModified: now,
      ETag: `"etag-${i}"`,
    });
  }

  const servers = await startLocalGarageServers({
    bucket: "backups",
    bucketId,
    objects,
    accessKeyId,
    adminToken,
  });

  try {
    const writeConfig = (extra = {}) =>
      fs.writeFileSync(
        configFile,
        JSON.stringify({
          buckets: [
            {
              bucketId,
              bucketName: "backups",
              accessKeyId,
              secretAccessKey,
              region: "garage",
              enabled: true,
              ...extra,
            },
          ],
        })
      );

    writeConfig();

    const workerPath = path.resolve(process.cwd(), "scripts/index-worker.mjs");
    const baseEnv = {
      ...process.env,
      GARAGE_API_BASE_URL: servers.adminEndpoint,
      GARAGE_ADMIN_TOKEN: adminToken,
      S3_API_ENDPOINT: servers.s3Endpoint,
      SEARCH_INDEX_ENABLED: "true",
      SEARCH_INDEX_CLUSTER_ID: "e2e-cluster",
      SEARCH_INDEX_DIR: indexDir,
      SEARCH_INDEX_CONFIG_FILE: configFile,
      SEARCH_INDEX_LIST_REQUESTS_PER_SECOND: "100",
      SEARCH_INDEX_MIN_FREE_BYTES: "0",
    };

    // 1. P0: missing GARAGE_ADMIN_TOKEN -> refused
    const envNoAdmin = { ...baseEnv };
    delete envNoAdmin.GARAGE_ADMIN_TOKEN;
    await assert.rejects(
      () => execFileAsync(process.execPath, [workerPath, "--once"], { env: envNoAdmin }),
      /GARAGE_ADMIN_TOKEN is required/
    );

    // 2. P0: per-bucket endpoint override pointing to different origin -> refused
    writeConfig({ endpoint: "http://127.0.0.1:9999" });
    await assert.rejects(
      () => execFileAsync(process.execPath, [workerPath, "--once"], { env: baseEnv }),
      /Per-bucket S3 endpoint override/
    );
    writeConfig();

    // 3. P0: alias resolves to wrong physical bucketId -> refused
    servers.setResolvedBucketId(wrongBucketId);
    await assert.rejects(
      () => execFileAsync(process.execPath, [workerPath, "--once"], { env: baseEnv }),
      /Physical bucket ID mismatch/
    );

    // 4. P0: worker key has read permission on a second bucket -> refused (prevents ABA swap leakage)
    servers.setResolvedBucketId(bucketId);
    servers.setExtraReadableBuckets([
      {
        id: wrongBucketId,
        globalAliases: ["tenant-b"],
        localAliases: [],
        permissions: { read: true, write: false, owner: false },
      },
    ]);
    await assert.rejects(
      () => execFileAsync(process.execPath, [workerPath, "--once"], { env: baseEnv }),
      /dedicated single-bucket read-only key/
    );

    // 4b. Security hardening: worker key with write/owner permissions -> refused (must be strictly read-only)
    servers.setExtraReadableBuckets([]);
    servers.setTargetPermissions({ read: true, write: true, owner: false });
    await assert.rejects(
      () => execFileAsync(process.execPath, [workerPath, "--once"], { env: baseEnv }),
      /strictly read-only/
    );
    servers.setTargetPermissions({ read: true, write: false, owner: true });
    await assert.rejects(
      () => execFileAsync(process.execPath, [workerPath, "--once"], { env: baseEnv }),
      /strictly read-only/
    );
    servers.setTargetPermissions({ read: true, write: false, owner: false });

    const scope = { clusterId: "e2e-cluster", bucketId };
    assert.equal(readBucketManifest(scope, indexDir), null, "No index may be published after security rejections");

    // 5. Valid dedicated single-bucket read-only key -> builds and publishes generation-000001
    servers.setExtraReadableBuckets([]);
    const { stdout, stderr } = await execFileAsync(process.execPath, [workerPath, "--once"], {
      env: baseEnv,
    });
    assert.ok(stdout.includes("Published generation-000001"), `Unexpected worker output: ${stdout}\n${stderr}`);

    const result = querySearchIndex({
      scope,
      query: "quarterly_report",
      limit: 50,
      rootDir: indexDir,
    });
    assert.equal(result.ok, true);
    assert.equal(result.complete, true);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].Key, "org-4/year-2026/Customer_Quarterly_Report.pdf");

    // 6. P1 scheduling: dirty marker during cooldown is DELAYED (never dropped!), and failed force respects backoff
    const writtenDirty = writeDirtyMarker(scope, "webui-upload", indexDir, { force: false });
    assert.ok(readDirtyMarker(scope, indexDir), "Dirty marker must NEVER be dropped during cooldown");

    const nowMs = Date.now();
    const d1 = evaluateRebuildDecision(scope, { refreshIntervalSeconds: 3600 }, {
      defaultIntervalSec: 3600,
      rootDir: indexDir,
      dirtyCooldownMs: 60_000,
      nowMs: nowMs + 5_000,
    });
    assert.equal(d1.rebuild, false, "Non-forced dirty should wait during 60s cooldown");
    assert.ok(d1.reason.includes("cooldown"));
    assert.ok(readDirtyMarker(scope, indexDir), "Dirty marker must remain on disk while delayed");

    const d2 = evaluateRebuildDecision(scope, { refreshIntervalSeconds: 3600 }, {
      defaultIntervalSec: 3600,
      rootDir: indexDir,
      dirtyCooldownMs: 60_000,
      nowMs: nowMs + 65_000,
    });
    assert.equal(d2.rebuild, true, "Delayed dirty marker must trigger rebuild once cooldown passes");

    // Failed force request respects backoff until a NEW force request arrives
    const forced1 = writeDirtyMarker(scope, "admin-refresh", indexDir, { force: true });
    const backoffAfterForceFail = {
      failures: 1,
      nextRetryAt: nowMs + 30_000,
      lastFailedForceAt: forced1.requestedAt,
    };
    const d3 = evaluateRebuildDecision(scope, { refreshIntervalSeconds: 3600 }, {
      defaultIntervalSec: 3600,
      rootDir: indexDir,
      dirtyCooldownMs: 60_000,
      nowMs: nowMs + 5_000,
      backoffState: backoffAfterForceFail,
    });
    assert.equal(d3.rebuild, false, "Restored failed force request must respect backoff");
    assert.ok(d3.reason.includes("backoff"));

    // A brand-new admin force click bypasses backoff
    await new Promise((r) => setTimeout(r, 10));
    const forced2 = writeDirtyMarker(scope, "admin-refresh-retry", indexDir, { force: true });
    assert.notEqual(forced2.requestedAt, forced1.requestedAt);
    const d4 = evaluateRebuildDecision(scope, { refreshIntervalSeconds: 3600 }, {
      defaultIntervalSec: 3600,
      rootDir: indexDir,
      dirtyCooldownMs: 60_000,
      nowMs: nowMs + 5_000,
      backoffState: backoffAfterForceFail,
    });
    assert.equal(d4.rebuild, true, "New admin force click must bypass backoff");
    assert.ok(writtenDirty.requestedAt);
  } finally {
    await servers.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
