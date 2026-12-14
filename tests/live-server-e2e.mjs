import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { compareUtf8KeysCore, getBucketIndexDir } from "../src/lib/search-index-core.mjs";

const execFileAsync = promisify(execFile);

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function decodeCursorPayload(cursor) {
  const [encoded] = cursor.split(".");
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
}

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
    [
      "GKreadonly00000000000004",
      {
        secret: "4444444444444444444444444444444444444444444444444444444444444444",
        buckets: [
          {
            id: BUCKET_ID_A,
            globalAliases: ["backups"],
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
  const objectTagsByBucketId = new Map([
    [BUCKET_ID_A, new Map()],
    [BUCKET_ID_B, new Map()],
  ]);
  let taggingSupported = true;
  let bucketAV3State = {
    id: BUCKET_ID_A,
    created: "2026-12-13T10:00:00Z",
    globalAliases: ["backups"],
    websiteAccess: {
      enabled: false,
      indexDocument: "index.html",
      errorDocument: "404.html",
      routingRules: [],
    },
    anonymousAccess: null,
    tags: null,
    quotas: { maxSize: null, maxObjects: null },
    keys: [],
    objects: 0,
    bytes: 0,
    unfinishedUploads: 0,
    unfinishedMultipartUploads: 0,
    unfinishedMultipartUploadParts: 0,
    unfinishedMultipartUploadBytes: 0,
  };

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

  putObj(BUCKET_ID_A, "REPORT.txt", "root report content", '"etag-root"');
  putObj(BUCKET_ID_A, "backup/2026/Annual_Report.pdf", "PDF-DATA-0123456789-END", '"etag-annual"');
  putObj(BUCKET_ID_A, "backup/2026/", "", '"etag-dirmarker"');
  putObj(BUCKET_ID_A, "backup/2026/empty_report.txt", "", '"etag-empty"');
  putObj(BUCKET_ID_A, "report/archive/data.zip", "zipdata", '"etag-dirmatch"');
  putObj(BUCKET_ID_A, 'customer-a/finance/Report_100%_final"v2".txt', "special chars content", '"etag-special"');
  putObj(BUCKET_ID_A, "customer-b/中文目录/2026年度报告.pdf", "chinese report content", '"etag-cn"');

  for (let i = 0; i < 150; i++) {
    putObj(
      BUCKET_ID_A,
      `bulk/batch-${String(i).padStart(3, "0")}/monthly_report_${String(i).padStart(3, "0")}.txt`,
      `report-${i}`,
      `"etag-bulk-${i}"`
    );
  }
  for (let i = 0; i < 1100; i++) {
    putObj(BUCKET_ID_A, `pad/file_${String(i).padStart(4, "0")}.dat`, "pad", `"etag-pad-${i}"`);
  }
  putObj(BUCKET_ID_A, "zzz/tail/late_needle_file.txt", "found after budget", '"etag-late"');
  putObj(BUCKET_ID_B, "secret/private_report.pdf", "other tenant secret", '"etag-other"');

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

  const adminServer = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "Forbidden" }));
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/v2/GetClusterStatus") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ layoutVersion: 1, nodes: [] }));
      return;
    }
    if (url.pathname === "/v2/GetNodeInfo") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: {
            node1: {
              nodeId: "node1",
              garageVersion: "v3.0.0-beta1",
              garageFeatures: [],
              rustVersion: "1.88.0",
              dbEngine: "lmdb",
            },
          },
          error: {},
        })
      );
      return;
    }
    if (url.pathname === "/v2/GetClusterStatistics") {
      // Exact Garage v3.0.0-beta1 flat GetClusterStatisticsResponse schema (from api.json)
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          bucketCount: 2,
          dataAvail: 1073741824,
          metadataAvail: 268435456,
          incompleteAvailInfo: false,
          totalObjectCount: 1200,
          totalObjectBytes: 123456,
          totalUnfinishedUploads: 0,
          totalUnfinishedMultipartUploads: 0,
        })
      );
      return;
    }
    if (url.pathname === "/v2/GetBucketInfo") {
      const id = url.searchParams.get("id");
      const alias = url.searchParams.get("globalAlias");
      if (id === BUCKET_ID_A || alias === "backups") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(bucketAV3State));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "NotFound" }));
      return;
    }
    if (url.pathname === "/v2/UpdateBucket" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (body.websiteAccess !== undefined) {
          // Faithfully reproduces Garage v3.0.0-beta1 src/api/admin/bucket.rs:352 quirk:
          // `let error_document = wa.error_document.or(old_config.index_document.clone());`
          const oldCfg = bucketAV3State.websiteAccess;
          bucketAV3State = {
            ...bucketAV3State,
            websiteAccess: {
              enabled: Boolean(body.websiteAccess.enabled),
              indexDocument:
                body.websiteAccess.indexDocument ??
                oldCfg.indexDocument ??
                (body.websiteAccess.enabled ? "index.html" : null),
              errorDocument: body.websiteAccess.errorDocument ?? oldCfg.indexDocument ?? null,
              routingRules: body.websiteAccess.routingRules ?? oldCfg.routingRules,
            },
          };
        }
        if (body.anonymousAccess !== undefined) {
          const ops = Array.isArray(body.anonymousAccess?.allowedOperations)
            ? [...new Set(body.anonymousAccess.allowedOperations)].sort()
            : [];
          bucketAV3State = {
            ...bucketAV3State,
            anonymousAccess: ops.length > 0 ? { allowedOperations: ops } : null,
          };
        }
        if (body.tags !== undefined) {
          const entries = Object.entries(body.tags || {});
          bucketAV3State = {
            ...bucketAV3State,
            tags: entries.length > 0 ? Object.fromEntries(entries) : null,
          };
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(bucketAV3State));
      });
      return;
    }
    if (url.pathname === "/v2/GetKeyInfo") {
      const id = url.searchParams.get("id");
      const k = keys.get(id);
      if (!k) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "NotFound" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ accessKeyId: id, name: id, permissions: { createBucket: false }, buckets: k.buckets }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const s3Server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    // Special route to test s3-proxy redirect blocking
    if (url.pathname === "/backups/redirect-test") {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }

    const auth = req.headers.authorization || "";
    const credMatch = auth.match(/Credential=([^/]+)\//);
    const accessKeyId = credMatch?.[1];
    const keyRecord = accessKeyId ? keys.get(accessKeyId) : null;

    const rawPath = url.pathname.replace(/^\/+/, "");
    const firstSlash = rawPath.indexOf("/");
    const bucketName = decodeURIComponent(firstSlash === -1 ? rawPath : rawPath.slice(0, firstSlash));
    const objectKey = firstSlash === -1 ? "" : decodeURIComponent(rawPath.slice(firstSlash + 1));

    // Unauthenticated (anonymous) S3 request handling mirroring Garage v3.0.0-beta1 api_server.rs:214-315 & 427-436
    if (!auth) {
      if (bucketName === "backups") {
        const allowed = bucketAV3State.anonymousAccess?.allowedOperations || [];
        const isAllowed = (op) => allowed.includes(op) || allowed.includes("*");
        // Only the 6 ctx.anon read endpoints execute anonymously; Put/Delete/HeadBucket are ALWAYS rejected!
        if (req.method === "GET" && objectKey && !url.searchParams.has("tagging") && isAllowed("GetObject")) {
          const obj = objectsByBucketId.get(BUCKET_ID_A).get(objectKey);
          if (!obj) {
            res.writeHead(404, { "Content-Type": "application/xml" });
            res.end("<Error><Code>NoSuchKey</Code></Error>");
            return;
          }
          res.writeHead(200, { "Content-Type": obj.ContentType, ETag: obj.ETag });
          res.end(obj.Body);
          return;
        }
      }
      res.writeHead(403, { "Content-Type": "application/xml" });
      res.end("<Error><Code>AccessDenied</Code><Message>Anonymous access denied</Message></Error>");
      return;
    }

    if (!keyRecord) {
      res.writeHead(403, { "Content-Type": "application/xml" });
      res.end("<Error><Code>InvalidAccessKeyId</Code><Message>Invalid Access Key</Message></Error>");
      return;
    }

    const bucketEntry = resolveKeyBucket(accessKeyId, bucketName);
    if (!bucketEntry) {
      res.writeHead(403, { "Content-Type": "application/xml" });
      res.end("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>");
      return;
    }

    const store = objectsByBucketId.get(bucketEntry.id);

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
        const items = slice.filter((x) => x.type === "obj").map((x) => x.obj);
        const prefixes = slice.filter((x) => x.type === "prefix").map((x) => x.Prefix);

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

    // S3 Object Tagging (?tagging) - Garage v3.0.0+ (returns 501 when taggingSupported=false)
    if (objectKey && url.searchParams.has("tagging")) {
      if (!taggingSupported) {
        res.writeHead(501, { "Content-Type": "application/xml" });
        res.end("<Error><Code>NotImplemented</Code><Message>Object tagging not implemented</Message></Error>");
        return;
      }
      const tagMap = objectTagsByBucketId.get(bucketEntry.id);
      if (req.method === "GET") {
        if (!bucketEntry.permissions.read) {
          res.writeHead(403, { "Content-Type": "application/xml" });
          res.end("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>");
          return;
        }
        if (!store.has(objectKey)) {
          res.writeHead(404, { "Content-Type": "application/xml" });
          res.end("<Error><Code>NoSuchKey</Code><Message>No Such Key</Message></Error>");
          return;
        }
        const tags = tagMap.get(objectKey) || [];
        const body = `<?xml version="1.0" encoding="UTF-8"?>
<Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <TagSet>${tags.map((t) => `<Tag><Key>${xmlEscape(t.Key)}</Key><Value>${xmlEscape(t.Value)}</Value></Tag>`).join("")}</TagSet>
</Tagging>`;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(body);
        return;
      }
      if (req.method === "PUT") {
        if (!bucketEntry.permissions.write) {
          res.writeHead(403, { "Content-Type": "application/xml" });
          res.end("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>");
          return;
        }
        if (!store.has(objectKey)) {
          res.writeHead(404, { "Content-Type": "application/xml" });
          res.end("<Error><Code>NoSuchKey</Code><Message>No Such Key</Message></Error>");
          return;
        }
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const xml = Buffer.concat(chunks).toString("utf8");
          const tags = [];
          const re = /<Tag>\s*<Key>([^<]*)<\/Key>\s*<Value>([^<]*)<\/Value>\s*<\/Tag>/g;
          let m;
          while ((m = re.exec(xml)) !== null) {
            tags.push({ Key: m[1], Value: m[2] });
          }
          tagMap.set(objectKey, tags);
          res.writeHead(200);
          res.end();
        });
        return;
      }
      if (req.method === "DELETE") {
        if (!bucketEntry.permissions.write) {
          res.writeHead(403, { "Content-Type": "application/xml" });
          res.end("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>");
          return;
        }
        tagMap.delete(objectKey);
        res.writeHead(204);
        res.end();
        return;
      }
    }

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
    setTaggingSupported: (enabled) => {
      taggingSupported = Boolean(enabled);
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
  const roConfig = {
    accessKeyId: "GKreadonly00000000000004",
    secretAccessKey: "4444444444444444444444444444444444444444444444444444444444444444",
  };

  fs.writeFileSync(
    configFile,
    JSON.stringify({
      buckets: [
        {
          bucketId: cluster.bucketIdA,
          bucketName: "backups",
          accessKeyId: roConfig.accessKeyId,
          secretAccessKey: roConfig.secretAccessKey,
          region: "garage",
          enabled: true,
        },
      ],
    })
  );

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
      SEARCH_SCAN_MAX_PAGES_PER_REQUEST: "1",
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
    const list1 = await (
      await postS3({ action: "list", config: rwConfig, params: { bucket: "backups", prefix: "pad/", delimiter: "/" } })
    ).json();
    assert.equal(list1.Contents.length, 1000);
    assert.equal(list1.IsTruncated, true);
    const list2 = await (
      await postS3({
        action: "list",
        config: rwConfig,
        params: { bucket: "backups", prefix: "pad/", delimiter: "/", continuationToken: list1.NextContinuationToken },
      })
    ).json();
    assert.equal(list2.Contents.length, 100);
    assert.equal(list2.IsTruncated, false);
    console.log("  PASS: Directory browse pagination (>1000 objects)");

    // 2. Live scan BEFORE index exists: mid-page cutoff + fixed expiresAt + Live Scan downloadRef + scan cursor bucketId binding!
    const collectedScan = [];
    let cursor = null;
    let firstExpiresAt = null;
    let firstScanItem = null;
    let firstScanCursor = null;
    let firstScanPage1Cursor = null;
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
      if (!firstScanPage1Cursor) {
        assert.ok(typeof data.firstPageCursor === "string" && data.firstPageCursor.length > 0, "Live Scan must return pinned firstPageCursor");
        firstScanPage1Cursor = data.firstPageCursor;
      }
      if (!firstScanItem && data.items.length > 0) {
        firstScanItem = data.items[0];
        assert.ok(firstScanItem.downloadRef, "Live Scan items must carry signed downloadRef when Admin API is configured");
      }
      collectedScan.push(...data.items.map((i) => i.Key));
      if (data.nextCursor) {
        if (!firstScanCursor) firstScanCursor = data.nextCursor;
        const decoded = decodeCursorPayload(data.nextCursor);
        if (firstExpiresAt === null) {
          firstExpiresAt = decoded.expiresAt;
        } else {
          assert.equal(decoded.expiresAt, firstExpiresAt, "Cursor expiresAt must NOT be extended across pages");
        }
      }
      if (data.complete) break;
      cursor = data.nextCursor;
    }
    assert.equal(collectedScan.length, 154);
    assert.equal(new Set(collectedScan).size, 154);

    // P1: Rebinding alias mid-Live-Scan invalidates both scan cursor (400) AND Live Scan downloadRef (409)!
    cluster.rebindAliasAtoB();
    assert.equal(
      (await postS3({ action: "search", config: rwConfig, params: { bucket: "backups", query: "report", cursor: firstScanCursor } })).status,
      400,
      "Live Scan cursor must be bound to physical bucketId"
    );
    assert.equal(
      (await postS3({
        action: "download-ticket",
        config: rwConfig,
        params: { bucket: "backups", key: firstScanItem.Key, etag: firstScanItem.ETag, downloadRef: firstScanItem.downloadRef },
      })).status,
      409,
      "Live Scan downloadRef must detect alias rebinding before download"
    );
    cluster.restoreAliasA();
    console.log("  PASS: Live S3 scan mid-page pagination, fixed expiresAt, and physical bucketId binding");

    // 3. Live scan 0-match budget continuation
    const late1 = await (
      await postS3({ action: "search", config: rwConfig, params: { bucket: "backups", query: "late_needle", mode: "scan", limit: 50 } })
    ).json();
    assert.equal(late1.items.length, 0);
    assert.equal(late1.complete, false);
    const late2 = await (
      await postS3({ action: "search", config: rwConfig, params: { bucket: "backups", query: "late_needle", mode: "scan", limit: 50, cursor: late1.nextCursor } })
    ).json();
    assert.equal(late2.items.length, 1);
    assert.equal(late2.complete, true);
    console.log("  PASS: Live S3 scan 0-match continuation cursor");

    // 4. Security: Write-Only 403, Cross-tenant 403, Tampered/Replay cursor 400, SSRF 403, s3-proxy 302 blocked (502)
    assert.equal((await postS3({ action: "search", config: woConfig, params: { bucket: "backups", query: "report" } })).status, 403);
    assert.equal((await postS3({ action: "search", config: otherConfig, params: { bucket: "backups", query: "report" } })).status, 403);
    assert.equal((await postS3({ action: "search", config: rwConfig, params: { bucket: "backups", query: "late_needle", cursor: late1.nextCursor + "x" } })).status, 400);
    assert.equal((await postS3({ action: "search", config: rwConfig, params: { bucket: "backups", query: "other", cursor: late1.nextCursor } })).status, 400);
    assert.equal((await postS3({ action: "list", config: { ...rwConfig, endpoint: "http://169.254.169.254" }, params: { bucket: "backups" } })).status, 403);

    const encodedEvil = Buffer.from("http://169.254.169.254").toString("base64url");
    assert.equal((await fetch(`${baseUrl}/s3-proxy/${encodedEvil}/backups/REPORT.txt`)).status, 403);

    const encodedAllowed = Buffer.from(cluster.s3Endpoint).toString("base64url");
    assert.equal(
      (await fetch(`${baseUrl}/s3-proxy/${encodedAllowed}/backups/redirect-test`, { redirect: "manual" })).status,
      502,
      "s3-proxy must block 3xx redirects"
    );
    console.log("  PASS: Auth, Cursor Tampering/Replay, SSRF allowlist, and s3-proxy redirect blocking");

    // 5. Run index-worker.mjs --once (with GARAGE_ADMIN_TOKEN physical bucket verification)
    const workerPath = path.resolve(process.cwd(), "scripts/index-worker.mjs");
    await execFileAsync(process.execPath, [workerPath, "--once"], {
      env: {
        ...process.env,
        GARAGE_API_BASE_URL: cluster.adminEndpoint,
        GARAGE_ADMIN_TOKEN: cluster.adminToken,
        S3_API_ENDPOINT: cluster.s3Endpoint,
        SEARCH_INDEX_ENABLED: "true",
        SEARCH_INDEX_CLUSTER_ID: "live-e2e",
        SEARCH_INDEX_DIR: indexDir,
        SEARCH_INDEX_CONFIG_FILE: configFile,
        SEARCH_INDEX_LIST_REQUESTS_PER_SECOND: "100",
        SEARCH_INDEX_MIN_FREE_BYTES: "0",
      },
    });

    // Read-Only user MUST be rejected (403) on search-index-mark-dirty!
    assert.equal(
      (await postS3({ action: "search-index-mark-dirty", config: roConfig, params: { bucket: "backups", key: "REPORT.txt" } })).status,
      403,
      "Read-only user must NOT be able to mark index dirty"
    );

    // Indexed search runs via Worker Thread, returns signed downloadRef AND pinned firstPageCursor!
    const idxData = await (
      await postS3({ action: "search", config: rwConfig, params: { bucket: "backups", query: "Annual_Report", mode: "auto", limit: 50 } })
    ).json();
    assert.equal(idxData.mode, "index");
    assert.equal(idxData.items.length, 1);
    assert.ok(idxData.items[0].downloadRef, "Indexed result must include signed downloadRef");
    assert.ok(idxData.firstPageCursor, "Indexed search must return pinned firstPageCursor for Previous Page");

    // P2: Returning to Page 1 of an earlier Live Scan using its firstPageCursor stays pinned to mode="scan"
    // even though the SQLite index is now ready and mode="auto" is requested!
    const pinnedScanPage1 = await (
      await postS3({
        action: "search",
        config: rwConfig,
        params: { bucket: "backups", query: "report", mode: "auto", limit: 100, cursor: firstScanPage1Cursor },
      })
    ).json();
    assert.equal(pinnedScanPage1.mode, "scan", "Live Scan firstPageCursor must stay pinned to scan even after index becomes ready");
    assert.equal(pinnedScanPage1.items.length, 100);

    // P1: Test firstPageCursor stays pinned to generation-000001 even after generation-000002 publishes!
    cluster.putObj(cluster.bucketIdA, "extra/Annual_Report_Gen2.pdf", "gen2 content", '"etag-gen2"');
    await execFileAsync(process.execPath, [workerPath, "--once"], {
      env: {
        ...process.env,
        GARAGE_API_BASE_URL: cluster.adminEndpoint,
        GARAGE_ADMIN_TOKEN: cluster.adminToken,
        S3_API_ENDPOINT: cluster.s3Endpoint,
        SEARCH_INDEX_ENABLED: "true",
        SEARCH_INDEX_CLUSTER_ID: "live-e2e",
        SEARCH_INDEX_DIR: indexDir,
        SEARCH_INDEX_CONFIG_FILE: configFile,
        SEARCH_INDEX_LIST_REQUESTS_PER_SECOND: "100",
        SEARCH_INDEX_MIN_FREE_BYTES: "0",
      },
    });
    // Fresh search sees 2 items (generation-000002)
    const freshGen2 = await (
      await postS3({ action: "search", config: rwConfig, params: { bucket: "backups", query: "Annual_Report", mode: "auto", limit: 50 } })
    ).json();
    assert.equal(freshGen2.items.length, 2, "Fresh search should read generation-000002");

    // Returning to Page 1 with firstPageCursor stays pinned to generation-000001 (1 item!)
    const pinnedGen1 = await (
      await postS3({
        action: "search",
        config: rwConfig,
        params: { bucket: "backups", query: "Annual_Report", mode: "auto", limit: 50, cursor: idxData.firstPageCursor },
      })
    ).json();
    assert.equal(pinnedGen1.mode, "index");
    assert.equal(pinnedGen1.items.length, 1, "firstPageCursor must stay pinned to generation-000001");

    // P1: Disabling bucket in config MUST immediately reject existing signed index cursors (409 INDEX_DISABLED)!
    const origConfigText = fs.readFileSync(configFile, "utf8");
    fs.writeFileSync(configFile, JSON.stringify({ buckets: [] }));
    const disabledCursorRes = await postS3({
      action: "search",
      config: rwConfig,
      params: { bucket: "backups", query: "Annual_Report", mode: "auto", cursor: idxData.firstPageCursor },
    });
    assert.equal(disabledCursorRes.status, 409, "Disabled index must reject previously signed index cursors");
    assert.equal((await disabledCursorRes.json()).code, "INDEX_DISABLED");
    fs.writeFileSync(configFile, origConfigText);

    // P1: Stale index MUST immediately reject existing signed index cursors (409 INDEX_STALE)!
    const idxDirForStale = getBucketIndexDir({ clusterId: "live-e2e", bucketId: cluster.bucketIdA }, indexDir);
    const manifestFile = path.join(idxDirForStale, "manifest.json");
    const origManifestText = fs.readFileSync(manifestFile, "utf8");
    const staleManifest = JSON.parse(origManifestText);
    staleManifest.scanCompletedAt = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    fs.writeFileSync(manifestFile, JSON.stringify(staleManifest));
    const staleCursorRes = await postS3({
      action: "search",
      config: rwConfig,
      params: { bucket: "backups", query: "Annual_Report", mode: "auto", cursor: idxData.firstPageCursor },
    });
    assert.equal(staleCursorRes.status, 409, "Stale index must reject previously signed index cursors");
    assert.equal((await staleCursorRes.json()).code, "INDEX_STALE");
    fs.writeFileSync(manifestFile, origManifestText);
    console.log("  PASS: firstPageCursor generation pinning & disabled/stale cursor rejection (409)");

    // 6. Download Ticket security: search-time downloadRef alias-rebind (409), HeadObject pre-check (412/404), 200 stream, 206 Range
    const annualObj = idxData.items[0];

    // 6a. Alias rebound AFTER search, BEFORE ticket creation -> 409 Conflict immediately!
    cluster.rebindAliasAtoB();
    const reboundTicketRes = await postS3({
      action: "download-ticket",
      config: rwConfig,
      params: { bucket: "backups", key: annualObj.Key, etag: annualObj.ETag, indexed: true, downloadRef: annualObj.downloadRef },
    });
    assert.equal(reboundTicketRes.status, 409, "Alias rebinding between search and download must return 409");
    cluster.restoreAliasA();

    // 6b. Normal ticket issuance + 200 stream + 206 Range
    const ticketRes = await postS3({
      action: "download-ticket",
      config: rwConfig,
      params: { bucket: "backups", key: annualObj.Key, etag: annualObj.ETag, indexed: true, downloadRef: annualObj.downloadRef },
    });
    assert.equal(ticketRes.status, 200);
    const { url: downloadUrl } = await ticketRes.json();

    const dl200 = await fetch(`${baseUrl}${downloadUrl}`);
    assert.equal(dl200.status, 200);
    assert.equal(await dl200.text(), "PDF-DATA-0123456789-END");

    const dl206 = await fetch(`${baseUrl}${downloadUrl}`, { headers: { Range: "bytes=0-7" } });
    assert.equal(dl206.status, 206);
    assert.equal(await dl206.text(), "PDF-DATA");

    // 6c. Overwrite object -> BOTH existing ticket GET (412) AND new download-ticket HeadObject pre-check (412)!
    cluster.putObj(cluster.bucketIdA, annualObj.Key, "OVERWRITTEN", '"etag-new"');
    assert.equal((await fetch(`${baseUrl}${downloadUrl}`)).status, 412);
    const precheck412 = await postS3({
      action: "download-ticket",
      config: rwConfig,
      params: { bucket: "backups", key: annualObj.Key, etag: annualObj.ETag, indexed: true, downloadRef: annualObj.downloadRef },
    });
    assert.equal(precheck412.status, 412, "HeadObject pre-check must surface 412 before issuing ticket");

    // 6d. Missing object -> HeadObject pre-check returns 404 before issuing ticket
    const precheck404 = await postS3({
      action: "download-ticket",
      config: rwConfig,
      params: { bucket: "backups", key: "does/not/exist.pdf" },
    });
    assert.equal(precheck404.status, 404);
    console.log("  PASS: DownloadRef alias-rebind 409, HeadObject pre-check 412/404, 200 stream, 206 Range");

    // 7. Explicit mode="index" degrades to Live Scan on corrupt DB AND page 2 STILL SUCCEEDS!
    const idxDir = getBucketIndexDir({ clusterId: "live-e2e", bucketId: cluster.bucketIdA }, indexDir);
    fs.writeFileSync(path.join(idxDir, "generation-000002.sqlite"), "corrupt");

    const deg1Res = await postS3({
      action: "search",
      config: rwConfig,
      params: { bucket: "backups", query: "report", mode: "index", limit: 50 },
    });
    assert.equal(deg1Res.status, 200);
    const deg1 = await deg1Res.json();
    assert.equal(deg1.mode, "scan", "Corrupt index must degrade to scan");
    assert.ok(deg1.nextCursor);

    const deg2Res = await postS3({
      action: "search",
      config: rwConfig,
      params: { bucket: "backups", query: "report", mode: "index", limit: 50, cursor: deg1.nextCursor },
    });
    assert.equal(deg2Res.status, 200, "Page 2 after index->scan degradation must succeed even with mode=index");
    const deg2 = await deg2Res.json();
    assert.equal(deg2.mode, "scan");
    assert.equal(deg2.items.length, 50);
    console.log("  PASS: Explicit mode=index degradation -> Page 2 pagination succeeds cleanly");

    // 8. Admin-only refresh check
    assert.equal((await postS3({ action: "search-index-refresh", config: rwConfig, params: { bucket: "backups" } })).status, 403);
    assert.equal(
      (await postS3({ action: "search-index-refresh", config: rwConfig, params: { bucket: "backups" } }, { Authorization: `Bearer ${cluster.adminToken}` })).status,
      200
    );
    console.log("  PASS: Admin-only search-index-refresh & Read-Only mark-dirty 403");

    // 9. Garage v3.0.0-beta1 Object Tagging & Admin API contract checks
    const tagKey = "REPORT.txt";
    const getEmptyTags = await postS3({ action: "getObjectTagging", config: rwConfig, params: { bucket: "backups", key: tagKey } });
    assert.equal(getEmptyTags.status, 200);
    assert.deepEqual((await getEmptyTags.json()).tags, []);

    const putTags = await postS3({
      action: "putObjectTagging",
      config: rwConfig,
      params: {
        bucket: "backups",
        key: tagKey,
        tags: [
          { Key: "env", Value: "prod" },
          { Key: "empty", Value: "" },
        ],
      },
    });
    assert.equal(putTags.status, 200);

    const getTags = await postS3({ action: "getObjectTagging", config: rwConfig, params: { bucket: "backups", key: tagKey } });
    assert.equal(getTags.status, 200);
    assert.deepEqual((await getTags.json()).tags, [
      { Key: "env", Value: "prod" },
      { Key: "empty", Value: "" },
    ]);

    // Validation & Read-only enforcement
    const badTags = await postS3({
      action: "putObjectTagging",
      config: rwConfig,
      params: {
        bucket: "backups",
        key: tagKey,
        tags: [
          { Key: "dup", Value: "1" },
          { Key: "dup", Value: "2" },
        ],
      },
    });
    assert.equal(badTags.status, 400);

    const roPutTags = await postS3({
      action: "putObjectTagging",
      config: roConfig,
      params: { bucket: "backups", key: tagKey, tags: [{ Key: "x", Value: "1" }] },
    });
    assert.equal(roPutTags.status, 403);

    const delTags = await postS3({ action: "deleteObjectTagging", config: rwConfig, params: { bucket: "backups", key: tagKey } });
    assert.equal(delTags.status, 200);
    const getAfterDel = await postS3({ action: "getObjectTagging", config: rwConfig, params: { bucket: "backups", key: tagKey } });
    assert.deepEqual((await getAfterDel.json()).tags, []);

    // Older Garage v2.x NotImplemented -> clean HTTP 501 + NOT_IMPLEMENTED
    cluster.setTaggingSupported(false);
    const notImplRes = await postS3({ action: "getObjectTagging", config: rwConfig, params: { bucket: "backups", key: tagKey } });
    assert.equal(notImplRes.status, 501);
    assert.equal((await notImplRes.json()).code, "NOT_IMPLEMENTED");
    cluster.setTaggingSupported(true);

    // Garage v3.0.0-beta1 Admin API proxy contract validated directly against api.json OpenAPI schema!
    const apiSpec = JSON.parse(fs.readFileSync(path.join(process.cwd(), "api.json"), "utf8"));
    const statsRequired = apiSpec.components.schemas.GetClusterStatisticsResponse.required;
    const statsRes = await fetch(`${baseUrl}/api/garage/v2/GetClusterStatistics`, {
      headers: { Authorization: `Bearer ${cluster.adminToken}` },
    });
    assert.equal(statsRes.status, 200);
    const statsBody = await statsRes.json();
    assert.equal(statsBody.freeform, undefined);
    for (const reqField of statsRequired) {
      assert.ok(Object.hasOwn(statsBody, reqField), `Missing required GetClusterStatisticsResponse field: ${reqField}`);
    }
    assert.equal(statsBody.bucketCount, 2);
    assert.equal(statsBody.totalObjectCount, 1200);
    assert.equal(statsBody.totalObjectBytes, 123456);

    // Website disable preserving non-null errorDocument even under beta1 bucket.rs:352 quirk
    const updV3Res = await fetch(`${baseUrl}/api/garage/v2/UpdateBucket?id=${encodeURIComponent(cluster.bucketIdA)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cluster.adminToken}`,
      },
      body: JSON.stringify({
        websiteAccess: { enabled: false, indexDocument: "index.html", errorDocument: "404.html" },
        anonymousAccess: { allowedOperations: ["GetObject", "HeadObject"] },
        tags: { env: "prod", team: "backup" },
      }),
    });
    assert.equal(updV3Res.status, 200);
    const updV3Body = await updV3Res.json();
    assert.deepEqual(updV3Body.anonymousAccess, { allowedOperations: ["GetObject", "HeadObject"] });
    assert.deepEqual(updV3Body.tags, { env: "prod", team: "backup" });
    assert.equal(updV3Body.websiteAccess.enabled, false);
    assert.equal(updV3Body.websiteAccess.errorDocument, "404.html");

    // Verify unauthenticated anonymous S3 behavior: GetObject ALLOWED, PutObject & HeadBucket REJECTED
    const anonGet = await fetch(`${cluster.s3Endpoint}/backups/REPORT.txt`);
    assert.equal(anonGet.status, 200);
    assert.equal(await anonGet.text(), "root report content");
    const anonPut = await fetch(`${cluster.s3Endpoint}/backups/anon-write.txt`, { method: "PUT", body: "blocked" });
    assert.equal(anonPut.status, 403);
    const anonHeadBucket = await fetch(`${cluster.s3Endpoint}/backups`, { method: "HEAD" });
    assert.equal(anonHeadBucket.status, 403);
    console.log("  PASS: Garage v3.0.0-beta1 Object Tagging (200/400/403/501), OpenAPI-verified stats, Website quirk & Anonymous S3 read/write boundaries");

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
