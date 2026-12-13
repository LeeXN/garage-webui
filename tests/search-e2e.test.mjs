import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { S3Client } from "@aws-sdk/client-s3";
import {
  buildBucketIndexGeneration,
  compareUtf8KeysCore,
  querySearchIndex,
} from "../src/lib/search-index-core.mjs";

const execFileAsync = promisify(execFile);

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Starts a local Garage v2.1.0-compatible S3 HTTP server for end-to-end tests
 * with real AWS SDK v3 S3Client + index-worker.mjs subprocess.
 */
async function startLocalS3Server({ bucket, objects, accessKeyId }) {
  const sorted = [...objects].sort((a, b) => compareUtf8KeysCore(a.Key, b.Key));

  const server = http.createServer((req, res) => {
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

    // ListObjectsV2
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

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("Standalone scripts/index-worker.mjs --once builds & persists SQLite FTS5 index over real AWS SDK v3 S3 HTTP", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "garage-webui-worker-e2e-"));
  const indexDir = path.join(tempDir, "index");
  const configFile = path.join(tempDir, "search-index.json");
  const bucketId = "1234567890abcdef".repeat(4);
  const accessKeyId = "GKtestreadonly0000000001";
  const secretAccessKey = "0123456789abcdef".repeat(4);
  const now = new Date("2026-12-13T12:00:00Z");

  // 1,350 objects across multiple folders (forces multi-page ListObjectsV2 > 1000)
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

  const s3Server = await startLocalS3Server({
    bucket: "backups",
    objects,
    accessKeyId,
  });

  try {
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        clusterId: "e2e-cluster",
        buckets: [
          {
            bucketId,
            bucketName: "backups",
            accessKeyId,
            secretAccessKey,
            region: "garage",
            endpoint: s3Server.endpoint,
            enabled: true,
          },
        ],
      })
    );

    const workerPath = path.resolve(process.cwd(), "scripts/index-worker.mjs");
    const { stdout, stderr } = await execFileAsync(process.execPath, [workerPath, "--once"], {
      env: {
        ...process.env,
        SEARCH_INDEX_ENABLED: "true",
        SEARCH_INDEX_DIR: indexDir,
        SEARCH_INDEX_CONFIG_FILE: configFile,
        SEARCH_INDEX_LIST_REQUESTS_PER_SECOND: "100",
      },
    });
    assert.ok(stdout.includes("Published generation-000001"), `Unexpected worker output: ${stdout}\n${stderr}`);

    // Verify persisted SQLite FTS5 index is immediately queryable
    const scope = { clusterId: "e2e-cluster", bucketId };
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

    // Verify S3 client directly works with buildBucketIndexGeneration as well
    const client = new S3Client({
      region: "garage",
      endpoint: s3Server.endpoint,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
    });
    const res2 = await buildBucketIndexGeneration(scope, client, {
      bucketName: "backups",
      rootDir: indexDir,
      listRequestsPerSecond: 100,
    });
    assert.equal(res2.manifest.activeGeneration, "generation-000002");
    assert.equal(res2.manifest.indexedObjects, 1350);
  } finally {
    await s3Server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
