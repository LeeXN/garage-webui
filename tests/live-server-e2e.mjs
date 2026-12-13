import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { compareUtf8KeysCore } from "../src/lib/search-index-core.mjs";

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
 * Local Garage v2.1.0 S3 + Admin API server for full end-to-end verification
 * of the running Next.js application + standalone index worker.
 */
async function startGarageV21TestCluster() {
  const ADMIN_TOKEN = "test-garage-v21-admin-token";
  const BUCKET_ID_A = "a".repeat(64);
  const BUCKET_ID_B = "b".repeat(64);

  const keys = new Map([
    [
      "GKreadwrite0000000000001",
      {
        secret: "1111111111111111111111111111111111111111111111111111111111111111",
        buckets: [
          {
            id: BUCKET_ID_A,
            globalAliases: ["backups"],
            localAliases: [],
            permissions: { read: true, write: true, owner: true },
          },
        ],
      },
    ],
    [
      "GKwriteonly0000000000002",
      {
        secret: "2222222222222222222222222222222222222222222222222222222222222222",
        buckets: [
          {
            id: BUCKET_ID_A,
            globalAliases: ["backups"],
            localAliases: [],
            permissions: { read: false, write: true, owner: false },
          },
        ],
      },
    ],
    [
      "GKotheruser0000000000003",
      {
        secret: "3333333333333333333333333333333333333333333333333333333333333333",
        buckets: [
          {
            id: BUCKET_ID_B,
            globalAliases: ["other-bucket"],
            localAliases: [],
            permissions: { read: true, write: false, owner: false },
          },
        ],
      },
    ],
  ]);

  const now = new Date("2026-12-13T10:00:00Z");
  const objectsByBucketId = new Map([
    [BUCKET_ID_A, new Map()],
    [BUCKET_ID_B, new Map()],
  ]);

  const putObj = (bucketId, key, content, etag) => {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    objectsByBucketId.get(bucketId).set(key, {
      Key: key,
      Body: buf,
      Size: buf.length,
      LastModified: now,
      ETag: etag || `"etag-${Buffer.from(key).toString("hex").slice(0, 12)}"`,
      ContentType: key.endsWith(".pdf") ? "application/pdf" : "text/plain; charset=utf-8",
    });
  };

  // Seed rich dataset in BUCKET_ID_A ("backups")
  putObj(BUCKET_ID_A, "REPORT.txt", "root report content", '"etag-root"');
  putObj(BUCKET_ID_A, "backup/2026/Annual_Report.pdf", "PDF-DATA-0123456789-END", '"etag-annual"');
  putObj(BUCKET_ID_A, "backup/2026/", "", '"etag-dirmarker"'); // dir marker
  putObj(BUCKET_ID_A, "backup/2026/empty_report.txt", "", '"etag-empty"'); // 0-byte file
  putObj(BUCKET_ID_A, "report/archive/data.zip", "zipdata", '"etag-dirmatch"'); // only dir matches
  putObj(BUCKET_ID_A, 'customer-a/finance/Report_100%_final"v2".txt', "special chars content", '"etag-special"');
  putObj(BUCKET_ID_A, "customer-b/中文目录/2026年度报告.pdf", "chinese report content", '"etag-cn"');

  // Add 150 matching objects in one single S3 page to test mid-page cursor resumption (limit=100)
  for (let i = 0; i < 150; i++) {
    putObj(
      BUCKET_ID_A,
      `bulk/batch-${String(i).padStart(3, "0")}/monthly_report_${String(i).padStart(3, "0")}.txt`,
      `report-${i}`,
      `"etag-bulk-${i}"`
    );
  }
  // Add 1,100 non-matching padding objects so we also test multi-page S3 listing (>1000) & browse pagination
  for (let i = 0; i < 1100; i++) {
    putObj(
      BUCKET_ID_A,
      `pad/file_${String(i).padStart(4, "0")}.dat`,
      "pad",
      `"etag-pad-${i}"`
    );
  }
  // One late matching object after all 1,100 padding objects (to verify 0-match budget continuation)
  putObj(BUCKET_ID_A, "zzz/tail/late_needle_file.txt", "found after budget", '"etag-late"');

  // Seed BUCKET_ID_B
  putObj(BUCKET_ID_B, "secret/private_report.pdf", "other tenant secret", '"etag-other"');

  // Allow mutating alias mapping to test alias rebinding protection
  const resolveKeyBucket = (accessKeyId, bucketName) => {
    const k = keys.get(accessKeyId);
    if (!k) return null;
    return (
      k.buckets.find((b) => b.localAliases?.includes(bucketName)) ||
      k.buckets.find((b) => b.globalAliases?.includes(bucketName)) ||
      k.buckets.find((b) => b.id === bucketName) ||
      null
    );
  };

  // --- Admin API Server (Garage v2.1.0 contract) ---
  const adminServer = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "Forbidden", message: "Invalid admin token" }));
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/v2/GetClusterStatus") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ layoutVersion: 1, nodes: [] }));
      return;
    }
    if (url.pathname === "/v2/GetKeyInfo") {
      const id = url.searchParams.get("id");
      const k = keys.get(id);
      if (!k) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "NotFound", message: "Key not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          accessKeyId: id,
          name: id,
          permissions: { createBucket: false },
          buckets: k.buckets,
        })
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "NotFound" }));
  });

  // --- S3 API Server (Garage v2.1.0 S3 contract) ---
  const s3Server = http.createServer((req, res) => {
    const auth = req.headers.authorization || "";
    const credMatch = auth.match(/Credential=([^/]+)\//);
    const accessKeyId = credMatch?.[1];
    const keyRecord = accessKeyId ? keys.get(accessKeyId) : null;
    if (!keyRecord) {
      res.writeHead(403, { "Content-Type": "application/xml" });
      res.end("<Error><Code>InvalidAccessKeyId</Code><Message>Invalid Access Key</Message></Error>");
      return;
    }

    const url = new URL(req.url, "http://127.0.0.1");
    const rawPath = url.pathname.replace(/^\/+/, "");
    const firstSlash = rawPath.indexOf("/");
    const bucketName = decodeURIComponent(firstSlash === -1 ? rawPath : rawPath.slice(0, firstSlash));
    const objectKey = firstSlash === -1 ? "" : decodeURIComponent(rawPath.slice(firstSlash + 1));

    const bucketEntry = resolveKeyBucket(accessKeyId, bucketName);
    if (!bucketEntry) {
      res.writeHead(403, { "Content-Type": "application/xml" });
      res.end("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>");
      return;
    }

    const store = objectsByBucketId.get(bucketEntry.id);

    // ListObjectsV2
    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      if (!bucketEntry.permissions.read) {
        res.writeHead(403, { "Content-Type": "application/xml" });
        res.end("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>");
        return;
      }

      const prefix = url.searchParams.get("prefix") || "";
      const delimiter = url.searchParams.get("delimiter") || "";
      const maxKeys = Math.min(1000, Number(url.searchParams.get("max-keys") || 1000));
      const token = url.searchParams.get("continuation-token");
      const startIndex = token ? Number(token) : 0;

      const allSorted = [...store.values()]
        .filter((o) => !prefix || o.Key.startsWith(prefix))
        .sort((a, b) => compareUtf8KeysCore(a.Key, b.Key));

      let items = [];
      let prefixes = [];

      if (delimiter) {
        const seenPrefixes = new Set();
        const combined = [];
        for (const obj of allSorted) {
          const rest = obj.Key.slice(prefix.length);
          const dIdx = rest.indexOf(delimiter);
          if (dIdx !== -1) {
            const cp = prefix + rest.slice(0, dIdx + delimiter.length);
            if (!seenPrefixes.has(cp)) {
              seenPrefixes.add(cp);
              combined.push({ type: "prefix", Prefix: cp });
            }
          } else {
            combined.push({ type: "obj", obj });
          }
        }
        const slice = combined.slice(startIndex, startIndex + maxKeys);
        const isTruncated = startIndex + maxKeys < combined.length;
        items = slice.filter((x) => x.type === "obj").map((x) => x.obj);
        prefixes = slice.filter((x) => x.type === "prefix").map((x) => x.Prefix);

        const body = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>${xmlEscape(bucketName)}</Name>
  <Prefix>${xmlEscape(prefix)}</Prefix>
  <Delimiter>${xmlEscape(delimiter)}</Delimiter>
  <MaxKeys>${maxKeys}</MaxKeys>
  <IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>
  ${isTruncated ? `<NextContinuationToken>${startIndex + maxKeys}</NextContinuationToken>` : ""}
  ${items.map((o) => `<Contents><Key>${xmlEscape(o.Key)}</Key><LastModified>${o.LastModified.toISOString()}</LastModified><ETag>${xmlEscape(o.ETag)}</ETag><Size>${o.Size}</Size></Contents>`).join("")}
  ${prefixes.map((p) => `<CommonPrefixes><Prefix>${xmlEscape(p)}</Prefix></CommonPrefixes>`).join("")}
</ListBucketResult>`;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(body);
        return;
      }

      const slice = allSorted.slice(startIndex, startIndex + maxKeys);
      const isTruncated = startIndex + maxKeys < allSorted.length;
      const body = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>${xmlEscape(bucketName)}</Name>
  <Prefix>${xmlEscape(prefix)}</Prefix>
  <MaxKeys>${maxKeys}</MaxKeys>
  <IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>
  ${isTruncated ? `<NextContinuationToken>${startIndex + maxKeys}</NextContinuationToken>` : ""}
  ${slice.map((o) => `<Contents><Key>${xmlEscape(o.Key)}</Key><LastModified>${o.LastModified.toISOString()}</LastModified><ETag>${xmlEscape(o.ETag)}</ETag><Size>${o.Size}</Size></Contents>`).join("")}
</ListBucketResult>`;
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(body);
      return;
    }

    // GetObject / HeadObject
    if ((req.method === "GET" || req.method === "HEAD") && objectKey) {
      if (!bucketEntry.permissions.read) {
        res.writeHead(403, { "Content-Type": "application/xml" });
        res.end("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>");
        return;
      }
      const obj = store.get(objectKey);
      if (!obj) {
        res.writeHead(404, { "Content-Type": "application/xml" });
        res.end("<Error><Code>NoSuchKey</Code><Message>No Such Key</Message></Error>");
        return;
      }
      const ifMatch = req.headers["if-match"];
      if (ifMatch && ifMatch !== obj.ETag) {
        res.writeHead(412, { "Content-Type": "application/xml" });
        res.end("<Error><Code>PreconditionFailed</Code><Message>Precondition Failed</Message></Error>");
        return;
      }

      const range = req.headers.range;
      if (range && req.method === "GET") {
        const m = range.match(/^bytes=(\d+)-(\d*)$/);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(obj.Size - 1, Number(m[2])) : obj.Size - 1;
          if (start >= obj.Size || start > end) {
            res.writeHead(416);
            res.end();
            return;
          }
          const slice = obj.Body.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Type": obj.ContentType,
            "Content-Length": String(slice.length),
            "Content-Range": `bytes ${start}-${end}/${obj.Size}`,
            "Accept-Ranges": "bytes",
            ETag: obj.ETag,
          });
          res.end(slice);
          return;
        }
      }

      res.writeHead(200, {
        "Content-Type": obj.ContentType,
        "Content-Length": String(obj.Size),
        "Accept-Ranges": "bytes",
        ETag: obj.ETag,
        "Last-Modified": obj.LastModified.toUTCString(),
      });
      res.end(req.method === "HEAD" ? undefined : obj.Body);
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
    adminToken: ADMIN_TOKEN,
    bucketIdA: BUCKET_ID_A,
    bucketIdB: BUCKET_ID_B,
    putObj,
    rebindAliasAtoB: () => {
      keys.get("GKreadwrite0000000000001").buckets[0].id = BUCKET_ID_B;
    },
    restoreAliasA: () => {
      keys.get("GKreadwrite0000000000001").buckets[0].id = BUCKET_ID_A;
    },
    close: async () => {
      await Promise.all([
        new Promise((resolve) => adminServer.close(resolve)),
        new Promise((resolve) => s3Server.close(resolve)),
      ]);
    },
  };
}

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Next.js server at ${url}`);
}

async function main() {
  const cluster = await startGarageV21TestCluster();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "garage-webui-live-e2e-"));
  const indexDir = path.join(tempDir, "index");
  const configFile = path.join(tempDir, "search-index.json");

  const rwConfig = {
    accessKeyId: "GKreadwrite0000000000001",
    secretAccessKey: "1111111111111111111111111111111111111111111111111111111111111111",
  };
  const woConfig = {
    accessKeyId: "GKwriteonly0000000000002",
    secretAccessKey: "2222222222222222222222222222222222222222222222222222222222222222",
  };
  const otherConfig = {
    accessKeyId: "GKotheruser0000000000003",
    secretAccessKey: "3333333333333333333333333333333333333333333333333333333333333333",
  };

  fs.writeFileSync(
    configFile,
    JSON.stringify({
      clusterId: "live-e2e",
      buckets: [
        {
          bucketId: cluster.bucketIdA,
          bucketName: "backups",
          accessKeyId: rwConfig.accessKeyId,
          secretAccessKey: rwConfig.secretAccessKey,
          region: "garage",
          endpoint: cluster.s3Endpoint,
          enabled: true,
        },
      ],
    })
  );

  // Pick a free port for Next.js standalone server
  const probeServer = http.createServer();
  await new Promise((r) => probeServer.listen(0, "127.0.0.1", r));
  const port = probeServer.address().port;
  await new Promise((r) => probeServer.close(r));

  const serverPath = path.resolve(process.cwd(), ".next/standalone/server.js");
  assert.ok(fs.existsSync(serverPath), `Missing ${serverPath}; run npm run build first`);

  const nextProc = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      GARAGE_API_BASE_URL: cluster.adminEndpoint,
      GARAGE_ADMIN_TOKEN: cluster.adminToken,
      S3_API_ENDPOINT: cluster.s3Endpoint,
      SHARE_ENCRYPTION_SECRET: "e2e-test-secret-0123456789abcdef",
      SEARCH_INDEX_ENABLED: "true",
      SEARCH_INDEX_CLUSTER_ID: "live-e2e",
      SEARCH_INDEX_DIR: indexDir,
      SEARCH_INDEX_CONFIG_FILE: configFile,
      SEARCH_SCAN_MAX_PAGES_PER_REQUEST: "1", // Force multi-request scan budget test!
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const postS3 = (body, headers = {}) =>
    fetch(`${baseUrl}/api/s3`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  try {
    await waitForServer(`${baseUrl}/api/health/admin-token`);
    console.log(`[live-e2e] Next.js standalone server ready on ${baseUrl}`);

    // 1. Directory browse pagination (>1000 items under pad/)
    const list1Res = await postS3({
      action: "list",
      config: rwConfig,
      params: { bucket: "backups", prefix: "pad/", delimiter: "/" },
    });
    assert.equal(list1Res.status, 200);
    const list1 = await list1Res.json();
    assert.equal(list1.Contents.length, 1000);
    assert.equal(list1.IsTruncated, true);
    assert.ok(list1.NextContinuationToken);

    const list2Res = await postS3({
      action: "list",
      config: rwConfig,
      params: { bucket: "backups", prefix: "pad/", delimiter: "/", continuationToken: list1.NextContinuationToken },
    });
    const list2 = await list2Res.json();
    assert.equal(list2.Contents.length, 100);
    assert.equal(list2.IsTruncated, false);
    console.log("  PASS: Directory browse pagination (>1000 objects)");

    // 2. Live scan BEFORE index exists: mid-page cutoff (150+ matching objects, limit=100)
    const collectedScan = [];
    let cursor = null;
    let scanCalls = 0;
    while (scanCalls++ < 10) {
      const res = await postS3({
        action: "search",
        config: rwConfig,
        params: { bucket: "backups", query: "report", mode: "auto", limit: 100, cursor },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      const data = await res.json();
      assert.equal(data.mode, "scan");
      collectedScan.push(...data.items.map((i) => i.Key));
      if (data.complete) break;
      assert.ok(data.nextCursor);
      cursor = data.nextCursor;
    }
    // 150 bulk + REPORT.txt + Annual_Report.pdf + empty_report.txt + Report_100%_final"v2".txt = 154
    assert.equal(collectedScan.length, 154);
    assert.equal(new Set(collectedScan).size, 154, "No duplicate items across mid-page scan pagination");
    assert.ok(!collectedScan.includes("report/archive/data.zip"), "Directory-only match must be excluded");
    assert.ok(!collectedScan.includes("backup/2026/"), "Directory marker must be excluded");
    assert.ok(collectedScan.includes("backup/2026/empty_report.txt"), "0-byte normal file must be included");
    console.log("  PASS: Live S3 scan mid-page cursor pagination (154 matches, 0 dupes, 0 skips)");

    // 3. Live scan 0-match budget continuation (maxPages=1, needle is on page 2!)
    const late1Res = await postS3({
      action: "search",
      config: rwConfig,
      params: { bucket: "backups", query: "late_needle", mode: "scan", limit: 50 },
    });
    const late1 = await late1Res.json();
    assert.equal(late1.items.length, 0);
    assert.equal(late1.complete, false, "Must NOT report complete=true when scan budget hit");
    assert.ok(late1.nextCursor);

    const late2Res = await postS3({
      action: "search",
      config: rwConfig,
      params: { bucket: "backups", query: "late_needle", mode: "scan", limit: 50, cursor: late1.nextCursor },
    });
    const late2 = await late2Res.json();
    assert.equal(late2.items.length, 1);
    assert.equal(late2.items[0].Key, "zzz/tail/late_needle_file.txt");
    assert.equal(late2.complete, true);
    console.log("  PASS: Live S3 scan 0-match continuation cursor");

    // 4. Security: Write-Only key & Unauthorized tenant rejected (403)
    const woRes = await postS3({
      action: "search",
      config: woConfig,
      params: { bucket: "backups", query: "report" },
    });
    assert.equal(woRes.status, 403);

    const crossTenantRes = await postS3({
      action: "search",
      config: otherConfig,
      params: { bucket: "backups", query: "report" },
    });
    assert.equal(crossTenantRes.status, 403);

    // Tampered cursor rejected (400)
    const tamperedRes = await postS3({
      action: "search",
      config: rwConfig,
      params: { bucket: "backups", query: "late_needle", cursor: late1.nextCursor + "tampered" },
    });
    assert.equal(tamperedRes.status, 400);

    // Cursor replayed with different query rejected (400)
    const wrongQueryRes = await postS3({
      action: "search",
      config: rwConfig,
      params: { bucket: "backups", query: "different_query", cursor: late1.nextCursor },
    });
    assert.equal(wrongQueryRes.status, 400);

    // SSRF blocked on BOTH /api/s3 AND /s3-proxy
    const ssrfApiRes = await postS3({
      action: "list",
      config: { ...rwConfig, endpoint: "http://169.254.169.254" },
      params: { bucket: "backups" },
    });
    assert.equal(ssrfApiRes.status, 403);

    const encodedEvil = Buffer.from("http://169.254.169.254").toString("base64url");
    const ssrfProxyRes = await fetch(`${baseUrl}/s3-proxy/${encodedEvil}/backups/REPORT.txt`);
    assert.equal(ssrfProxyRes.status, 403);
    console.log("  PASS: Auth, Write-Only 403, Cursor Tampering/Replay, and SSRF protection");

    // 5. Run standalone index-worker.mjs --once -> verify SQLite FTS5 mode switches automatically!
    const workerPath = path.resolve(process.cwd(), "scripts/index-worker.mjs");
    await execFileAsync(process.execPath, [workerPath, "--once"], {
      env: {
        ...process.env,
        SEARCH_INDEX_ENABLED: "true",
        SEARCH_INDEX_CLUSTER_ID: "live-e2e",
        SEARCH_INDEX_DIR: indexDir,
        SEARCH_INDEX_CONFIG_FILE: configFile,
        SEARCH_INDEX_LIST_REQUESTS_PER_SECOND: "100",
      },
    });

    const statusRes = await postS3({
      action: "search-index-status",
      config: rwConfig,
      params: { bucket: "backups" },
    });
    assert.equal(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.equal(statusData.state, "ready");
    assert.equal(statusData.indexedObjects, 1257);

    // Now mode="auto" uses SQLite FTS5 index!
    const idxSearchRes = await postS3({
      action: "search",
      config: rwConfig,
      params: { bucket: "backups", query: "年度报告", mode: "auto", limit: 50 },
    });
    assert.equal(idxSearchRes.status, 200);
    const idxData = await idxSearchRes.json();
    assert.equal(idxData.mode, "index");
    assert.equal(idxData.items.length, 1);
    assert.equal(idxData.items[0].Key, "customer-b/中文目录/2026年度报告.pdf");

    // Admin-only search-index-refresh check
    const unauthRefresh = await postS3({
      action: "search-index-refresh",
      config: rwConfig,
      params: { bucket: "backups" },
    });
    assert.equal(unauthRefresh.status, 403);

    const authRefresh = await postS3(
      {
        action: "search-index-refresh",
        config: rwConfig,
        params: { bucket: "backups" },
      },
      { Authorization: `Bearer ${cluster.adminToken}` }
    );
    assert.equal(authRefresh.status, 200);
    const authRefreshData = await authRefresh.json();
    assert.equal(authRefreshData.requested, true);
    assert.equal(authRefreshData.status.dirty, true);
    console.log("  PASS: SQLite FTS5 index auto-activation, CJK search, and admin-only index refresh");

    // 6. Controlled Streaming Download Ticket (200, Range 206, ETag 412, Alias Rebind 409, Invalid 404)
    const ticketRes = await postS3({
      action: "download-ticket",
      config: rwConfig,
      params: {
        bucket: "backups",
        key: "backup/2026/Annual_Report.pdf",
        etag: '"etag-annual"',
        indexed: true,
      },
    });
    assert.equal(ticketRes.status, 200);
    const { url: downloadUrl } = await ticketRes.json();
    assert.ok(downloadUrl.startsWith("/api/s3/download/"));

    const dl200 = await fetch(`${baseUrl}${downloadUrl}`);
    assert.equal(dl200.status, 200);
    assert.equal(await dl200.text(), "PDF-DATA-0123456789-END");
    assert.ok(dl200.headers.get("content-disposition").includes('attachment; filename="Annual_Report.pdf"'));
    assert.equal(dl200.headers.get("x-content-type-options"), "nosniff");
    assert.equal(dl200.headers.get("cache-control"), "private, no-store");

    // Range 206
    const dl206 = await fetch(`${baseUrl}${downloadUrl}`, {
      headers: { Range: "bytes=0-7" },
    });
    assert.equal(dl206.status, 206);
    assert.equal(await dl206.text(), "PDF-DATA");
    assert.equal(dl206.headers.get("content-range"), "bytes 0-7/23");

    // ETag changed -> 412 Precondition Failed
    cluster.putObj(cluster.bucketIdA, "backup/2026/Annual_Report.pdf", "OVERWRITTEN", '"etag-new"');
    const dl412 = await fetch(`${baseUrl}${downloadUrl}`);
    assert.equal(dl412.status, 412);

    // Alias rebinding -> 409 Conflict
    cluster.rebindAliasAtoB();
    const dl409 = await fetch(`${baseUrl}${downloadUrl}`);
    assert.equal(dl409.status, 409);
    cluster.restoreAliasA();

    // Invalid ticket -> 404
    const dl404 = await fetch(`${baseUrl}/api/s3/download/nonexistent-ticket-id-1234567890`);
    assert.equal(dl404.status, 404);
    console.log("  PASS: Download tickets (200 stream, 206 Range, 412 ETag mismatch, 409 Alias rebind, 404 invalid)");

    console.log("\nALL LIVE END-TO-END TESTS PASSED!");
  } finally {
    nextProc.kill();
    await cluster.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("LIVE E2E FAILED:", err);
  process.exit(1);
});
