import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";

export const SCHEMA_VERSION = 1;

export function foldNameCore(value) {
  return String(value).normalize("NFC").toLowerCase();
}

export function extractFilenameCore(key) {
  const idx = key.lastIndexOf("/");
  return idx === -1 ? key : key.slice(idx + 1);
}

export function compareUtf8KeysCore(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * Shared deterministic Cluster ID resolver used by BOTH WebUI and index-worker.mjs.
 * Never trusts an arbitrary per-config clusterId override that could diverge from WebUI.
 */
export function resolveTrustedClusterIdCore(env = process.env) {
  const explicit = env.SEARCH_INDEX_CLUSTER_ID?.trim();
  if (explicit) {
    const sanitized = explicit.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
    if (sanitized) return sanitized;
  }
  const adminBase = (env.GARAGE_API_BASE_URL || "http://localhost:3903").trim();
  try {
    const origin = new URL(adminBase).origin.toLowerCase();
    return "cluster-" + crypto.createHash("sha256").update(origin).digest("hex").slice(0, 12);
  } catch {
    return "default";
  }
}

/**
 * Shared server-configured S3 endpoint allowlist used by WebUI, s3-proxy, and index-worker.
 */
export function getAllowedS3EndpointOriginsCore(env = process.env) {
  const origins = new Set();
  const primary = env.S3_API_ENDPOINT || "http://localhost:3900";
  const rawList = [primary, ...(env.ALLOWED_S3_ENDPOINTS || "").split(",")];

  for (const item of rawList) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.add(parsed.origin.toLowerCase());
      }
    } catch {
      // ignore invalid configured entries
    }
  }
  return origins;
}

export function isAllowedS3EndpointCore(candidate, env = process.env) {
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return getAllowedS3EndpointOriginsCore(env).has(parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Resolves physical Garage bucket ID and full key bucket list via Garage Admin API.
 * Precedence: localAliases -> globalAliases -> physical bucket id.
 */
export async function resolvePhysicalBucketIdCore({
  adminBaseUrl,
  adminToken,
  accessKeyId,
  bucketNameOrAlias,
  signal,
  timeoutMs = 5000,
}) {
  if (!adminToken || !accessKeyId || !bucketNameOrAlias) return null;
  const base = (adminBaseUrl || "http://localhost:3903").replace(/\/+$/, "");
  const effectiveSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

  try {
    const res = await fetch(
      `${base}/v2/GetKeyInfo?id=${encodeURIComponent(accessKeyId)}`,
      {
        headers: { Authorization: `Bearer ${adminToken}` },
        redirect: "manual",
        signal: effectiveSignal,
      }
    );
    if (!res.ok) return null;
    const keyData = await res.json();
    const buckets = Array.isArray(keyData?.buckets) ? keyData.buckets : [];

    // 1. Local alias takes precedence for a key in Garage S3
    let matched = buckets.find((b) => b.localAliases?.includes(bucketNameOrAlias));
    // 2. Global alias
    if (!matched) {
      matched = buckets.find((b) => b.globalAliases?.includes(bucketNameOrAlias));
    }
    // 3. Direct physical bucket ID
    if (!matched) {
      matched = buckets.find((b) => b.id === bucketNameOrAlias);
    }

    if (!matched || !matched.id) return null;
    const readableBucketIds = buckets
      .filter((b) => b && b.id && Boolean(b.permissions?.read))
      .map((b) => String(b.id));
    const anyWriteOrOwner = buckets.some(
      (b) => Boolean(b?.permissions?.write || b?.permissions?.owner)
    );
    const createBucketPermission = Boolean(keyData?.permissions?.createBucket);

    return {
      bucketId: String(matched.id),
      permissions: {
        read: Boolean(matched.permissions?.read),
        write: Boolean(matched.permissions?.write),
        owner: Boolean(matched.permissions?.owner),
      },
      readableBucketIds,
      anyWriteOrOwner,
      createBucketPermission,
    };
  } catch {
    return null;
  }
}

/**
 * Computes an exclusive upper bound string for UTF-8 / COLLATE BINARY prefix range scans.
 */
export function computePrefixUpperBound(prefix) {
  if (!prefix) return null;
  const codePoints = Array.from(prefix, (ch) => ch.codePointAt(0));
  for (let i = codePoints.length - 1; i >= 0; i--) {
    let cp = codePoints[i];
    if (cp < 0x10ffff) {
      cp += 1;
      if (cp >= 0xd800 && cp <= 0xdfff) {
        cp = 0xe000;
      }
      codePoints[i] = cp;
      return String.fromCodePoint(...codePoints.slice(0, i + 1));
    }
  }
  return null;
}

/**
 * Escapes a folded search query as an FTS5 literal phrase string.
 */
export function escapeFts5LiteralPhrase(foldedQuery) {
  return `"${foldedQuery.replace(/"/g, '""')}"`;
}

export function isSearchIndexEnabled(env = process.env) {
  return String(env.SEARCH_INDEX_ENABLED || "false").toLowerCase() === "true";
}

export function getSearchIndexRootDir(env = process.env) {
  return path.resolve(env.SEARCH_INDEX_DIR || "/data/search-index");
}

export function sanitizeSegment(seg) {
  if (!seg || typeof seg !== "string") {
    throw new Error("Invalid index path segment");
  }
  const clean = seg.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!clean || clean === "." || clean === ".." || clean.includes("..")) {
    throw new Error("Unsafe index path segment");
  }
  return clean;
}

export function getBucketIndexDir(scope, rootDir = getSearchIndexRootDir()) {
  const cluster = sanitizeSegment(scope.clusterId);
  const bucket = sanitizeSegment(scope.bucketId);
  const resolvedRoot = path.resolve(rootDir);
  const target = path.resolve(resolvedRoot, cluster, bucket);
  if (!target.startsWith(resolvedRoot + path.sep)) {
    throw new Error("Index path escapes configured root directory");
  }
  return target;
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function readBucketManifest(scope, rootDir = getSearchIndexRootDir()) {
  const dir = getBucketIndexDir(scope, rootDir);
  return readJsonSafe(path.join(dir, "manifest.json"));
}

export function readBucketStatusFile(scope, rootDir = getSearchIndexRootDir()) {
  const dir = getBucketIndexDir(scope, rootDir);
  return readJsonSafe(path.join(dir, "status.json"));
}

export function readDirtyMarker(scope, rootDir = getSearchIndexRootDir()) {
  const dir = getBucketIndexDir(scope, rootDir);
  return readJsonSafe(path.join(dir, "dirty.json"));
}

/**
 * Writes dirty.json without dropping updates during cooldown.
 * Cooldown throttling is enforced by the worker when scheduling builds (delay, never drop).
 * Multiple rapid updates coalesce into a single dirty.json while preserving `force` if already set.
 */
export function writeDirtyMarker(scope, reason, rootDir = getSearchIndexRootDir(), options = {}) {
  const dir = getBucketIndexDir(scope, rootDir);
  const dirtyPath = path.join(dir, "dirty.json");
  const force = Boolean(options.force);
  const nowIso = new Date().toISOString();

  const existing = readJsonSafe(dirtyPath);
  const payload = {
    requestedAt: force ? nowIso : (existing?.requestedAt || nowIso),
    latestAt: nowIso,
    reason: force ? (reason || "admin-refresh") : (reason || existing?.reason || "update"),
    force: Boolean(existing?.force || force),
  };
  writeJsonAtomic(dirtyPath, payload);
  return { ...payload, coalesced: Boolean(existing) };
}

export function clearDirtyMarker(scope, rootDir = getSearchIndexRootDir()) {
  const dir = getBucketIndexDir(scope, rootDir);
  const dirtyPath = path.join(dir, "dirty.json");
  try {
    if (fs.existsSync(dirtyPath)) fs.unlinkSync(dirtyPath);
  } catch {
    // ignore cleanup error
  }
}

/**
 * Atomically claims dirty.json by moving it to dirty.inprogress.json before scanning.
 * Any NEW dirty.json written during the scan remains untouched for the next build pass.
 */
function claimDirtyMarker(dir) {
  const dirtyPath = path.join(dir, "dirty.json");
  const inProgressPath = path.join(dir, "dirty.inprogress.json");
  try {
    if (fs.existsSync(dirtyPath)) {
      fs.renameSync(dirtyPath, inProgressPath);
      return true;
    }
  } catch {
    // ignore race if another process moved it
  }
  return fs.existsSync(inProgressPath);
}

function completeClaimedDirtyMarker(dir) {
  const inProgressPath = path.join(dir, "dirty.inprogress.json");
  try {
    if (fs.existsSync(inProgressPath)) fs.unlinkSync(inProgressPath);
  } catch {
    // ignore
  }
}

function restoreClaimedDirtyMarker(dir) {
  const dirtyPath = path.join(dir, "dirty.json");
  const inProgressPath = path.join(dir, "dirty.inprogress.json");
  try {
    if (fs.existsSync(inProgressPath)) {
      if (!fs.existsSync(dirtyPath)) {
        fs.renameSync(inProgressPath, dirtyPath);
      } else {
        // A newer dirty.json already arrived during the failed build
        fs.unlinkSync(inProgressPath);
      }
    }
  } catch {
    // ignore
  }
}

export function loadIndexConfigFile(configPath = process.env.SEARCH_INDEX_CONFIG_FILE) {
  if (!configPath) return null;
  try {
    if (!fs.existsSync(configPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return parsed;
  } catch {
    return null;
  }
}

export function isBucketConfiguredForIndex(bucketId, configPath = process.env.SEARCH_INDEX_CONFIG_FILE) {
  const cfg = loadIndexConfigFile(configPath);
  if (!cfg || !Array.isArray(cfg.buckets)) return false;
  return cfg.buckets.some(
    (b) => b && (b.bucketId === bucketId || b.id === bucketId) && b.enabled !== false
  );
}

/**
 * Computes the effective index status for a physical bucket scope.
 * - Config file enablement ALWAYS takes precedence over leftover manifest files on disk.
 * - `stale` ALWAYS takes precedence over `refreshing` so expired indexes cannot serve queries.
 */
export function getBucketIndexStatus(scope, options = {}) {
  const env = options.env || process.env;
  const rootDir = options.rootDir || getSearchIndexRootDir(env);
  const enabled = options.enabled ?? isSearchIndexEnabled(env);
  const maxStaleSeconds = Math.max(
    60,
    Number(options.maxStaleSeconds ?? env.SEARCH_INDEX_MAX_STALE_SECONDS ?? 7200)
  );

  if (!enabled) {
    return {
      enabled: false,
      state: "disabled",
      activeGeneration: null,
      indexedObjects: 0,
      updatedAt: null,
      lastError: null,
      dirty: false,
      stale: false,
    };
  }

  const dir = getBucketIndexDir(scope, rootDir);
  const manifest = readJsonSafe(path.join(dir, "manifest.json"));
  const statusFile = readJsonSafe(path.join(dir, "status.json"));
  const dirty = Boolean(readJsonSafe(path.join(dir, "dirty.json")));

  // If SEARCH_INDEX_CONFIG_FILE is set (production), bucket MUST be enabled in config.
  // Removing or disabling a bucket in config immediately disables its index even if disk files remain.
  let configured;
  if (options.configured !== undefined) {
    configured = Boolean(options.configured);
  } else if (env.SEARCH_INDEX_CONFIG_FILE) {
    configured = isBucketConfiguredForIndex(scope.bucketId, env.SEARCH_INDEX_CONFIG_FILE);
  } else {
    configured = Boolean(manifest) || Boolean(statusFile);
  }

  if (!configured) {
    return {
      enabled: true,
      state: "disabled",
      activeGeneration: null,
      indexedObjects: 0,
      updatedAt: null,
      lastError: null,
      dirty: false,
      stale: false,
    };
  }

  const hasValidManifest =
    manifest &&
    typeof manifest.activeGeneration === "string" &&
    manifest.schemaVersion === SCHEMA_VERSION &&
    fs.existsSync(path.join(dir, `${manifest.activeGeneration}.sqlite`));

  const updatedAt = hasValidManifest ? manifest.scanCompletedAt || null : null;
  const ageSeconds = updatedAt ? (Date.now() - Date.parse(updatedAt)) / 1000 : Infinity;
  const isStale = hasValidManifest && Number.isFinite(ageSeconds) && ageSeconds > maxStaleSeconds;

  let state = "disabled";
  if (hasValidManifest && isStale) {
    // Stale overrides refreshing so an expired index is never queried even if refresh is stuck
    state = "stale";
  } else if (statusFile?.state === "building" && !hasValidManifest) {
    state = "building";
  } else if (statusFile?.state === "refreshing" && hasValidManifest) {
    state = "refreshing";
  } else if (statusFile?.state === "failed" && !hasValidManifest) {
    state = "failed";
  } else if (hasValidManifest) {
    state = "ready";
  } else if (configured) {
    state = "building";
  }

  return {
    enabled: true,
    state,
    activeGeneration: hasValidManifest ? manifest.activeGeneration : null,
    indexedObjects: hasValidManifest ? Number(manifest.indexedObjects || 0) : 0,
    updatedAt,
    lastError: statusFile?.lastError || null,
    dirty,
    stale: isStale,
    isKeyOrderMonotonic: hasValidManifest ? manifest.isKeyOrderMonotonic !== false : true,
  };
}

/**
 * Queries a specific generation SQLite FTS5 index file in read-only mode.
 */
export function querySearchIndex(options) {
  const {
    scope,
    query,
    prefix = "",
    limit = 100,
    generation,
    lastId = 0,
    rootDir = getSearchIndexRootDir(),
    maxShortQueryScanRows = 50000,
  } = options;

  const dir = getBucketIndexDir(scope, rootDir);
  const manifest = readJsonSafe(path.join(dir, "manifest.json"));
  const targetGeneration = generation || manifest?.activeGeneration;
  if (!targetGeneration || !/^generation-\d+$/.test(targetGeneration)) {
    return { ok: false, reason: "NO_ACTIVE_GENERATION" };
  }

  const dbPath = path.join(dir, `${targetGeneration}.sqlite`);
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: "GENERATION_NOT_FOUND" };
  }

  const foldedQuery = foldNameCore(query);
  if (!foldedQuery) {
    return {
      ok: true,
      generation: targetGeneration,
      items: [],
      complete: true,
      nextLastId: null,
      scannedObjects: 0,
    };
  }

  const clampedLimit = Math.min(200, Math.max(1, Math.floor(limit)));
  const codePointLength = Array.from(foldedQuery).length;
  const prefixUpper = prefix ? computePrefixUpperBound(prefix) : null;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 2000;");

    if (codePointLength >= 3) {
      const ftsPhrase = escapeFts5LiteralPhrase(foldedQuery);
      const clauses = [
        "objects_fts MATCH ?",
        "instr(o.filename_folded, ?) > 0",
      ];
      const bindParams = [ftsPhrase, foldedQuery];

      if (prefix) {
        if (prefixUpper) {
          clauses.push("o.key >= ? AND o.key < ?");
          bindParams.push(prefix, prefixUpper);
        } else {
          clauses.push("o.key >= ?");
          bindParams.push(prefix);
        }
        clauses.push("instr(o.key, ?) = 1");
        bindParams.push(prefix);
      }

      if (lastId > 0) {
        clauses.push("objects_fts.rowid > ?");
        bindParams.push(lastId);
      }

      const sql = `
        SELECT o.id, o.key, o.size, o.last_modified, o.etag
        FROM objects_fts
        CROSS JOIN objects o ON o.id = objects_fts.rowid
        WHERE ${clauses.join(" AND ")}
        ORDER BY objects_fts.rowid ASC
        LIMIT ?
      `;
      bindParams.push(clampedLimit + 1);

      const rows = db.prepare(sql).all(...bindParams);
      const hasMore = rows.length > clampedLimit;
      const pageRows = hasMore ? rows.slice(0, clampedLimit) : rows;
      const nextLastId = hasMore && pageRows.length > 0 ? Number(pageRows[pageRows.length - 1].id) : null;

      return {
        ok: true,
        generation: targetGeneration,
        items: pageRows.map(formatIndexRow),
        complete: !hasMore,
        nextLastId,
        scannedObjects: null,
      };
    } else {
      // Short query (< 3 Unicode code points): bounded row-window scan over `objects`
      const maxRow = db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM objects").get();
      const maxId = Number(maxRow?.max_id || 0);
      if (maxId === 0 || lastId >= maxId) {
        return {
          ok: true,
          generation: targetGeneration,
          items: [],
          complete: true,
          nextLastId: null,
          scannedObjects: maxId,
        };
      }

      const windowEnd = Math.min(maxId, lastId + Math.max(1000, maxShortQueryScanRows));
      const clauses = [
        "o.id > ?",
        "o.id <= ?",
        "instr(o.filename_folded, ?) > 0",
      ];
      const bindParams = [lastId, windowEnd, foldedQuery];

      if (prefix) {
        if (prefixUpper) {
          clauses.push("o.key >= ? AND o.key < ?");
          bindParams.push(prefix, prefixUpper);
        } else {
          clauses.push("o.key >= ?");
          bindParams.push(prefix);
        }
        clauses.push("instr(o.key, ?) = 1");
        bindParams.push(prefix);
      }

      const sql = `
        SELECT o.id, o.key, o.size, o.last_modified, o.etag
        FROM objects o
        WHERE ${clauses.join(" AND ")}
        ORDER BY o.id ASC
        LIMIT ?
      `;
      bindParams.push(clampedLimit + 1);

      const rows = db.prepare(sql).all(...bindParams);
      const hasMoreInWindow = rows.length > clampedLimit;
      const pageRows = hasMoreInWindow ? rows.slice(0, clampedLimit) : rows;

      let complete = false;
      let nextLastId = null;
      if (hasMoreInWindow && pageRows.length > 0) {
        nextLastId = Number(pageRows[pageRows.length - 1].id);
        complete = false;
      } else if (windowEnd < maxId) {
        nextLastId = windowEnd;
        complete = false;
      } else {
        complete = true;
        nextLastId = null;
      }

      return {
        ok: true,
        generation: targetGeneration,
        items: pageRows.map(formatIndexRow),
        complete,
        nextLastId,
        scannedObjects: hasMoreInWindow ? nextLastId : windowEnd,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: "INDEX_CORRUPT_OR_UNREADABLE",
      error: err?.message || String(err),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

function formatIndexRow(row) {
  return {
    Key: String(row.key),
    Size: Number(row.size || 0),
    LastModified: row.last_modified ? new Date(Number(row.last_modified)).toISOString() : null,
    ETag: row.etag ?? null,
  };
}

function nextGenerationName(currentGeneration) {
  if (!currentGeneration) return "generation-000001";
  const match = currentGeneration.match(/^generation-(\d+)$/);
  const num = match ? Number(match[1]) + 1 : 1;
  return `generation-${String(num).padStart(6, "0")}`;
}

function acquireBuildLock(dir) {
  const lockPath = path.join(dir, "build.lock");
  const lockContent = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  try {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    fs.writeFileSync(fd, lockContent, "utf8");
    fs.closeSync(fd);
    return () => {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    };
  } catch (err) {
    if (err && err.code === "EEXIST") {
      try {
        const stat = fs.statSync(lockPath);
        const existing = readJsonSafe(lockPath);
        let pidAlive = false;
        if (existing?.pid && typeof existing.pid === "number") {
          try {
            process.kill(existing.pid, 0);
            pidAlive = true;
          } catch {
            pidAlive = false;
          }
        }
        const ageMs = Date.now() - stat.mtimeMs;
        if (!pidAlive || ageMs > 6 * 3600 * 1000) {
          fs.unlinkSync(lockPath);
          return acquireBuildLock(dir);
        }
      } catch {
        // fall through
      }
      return null;
    }
    throw err;
  }
}

/**
 * Checks available disk space before starting an index build.
 */
export function checkAvailableDiskSpace(targetDir, minFreeBytes) {
  const threshold =
    minFreeBytes !== undefined
      ? Number(minFreeBytes)
      : Number(process.env.SEARCH_INDEX_MIN_FREE_BYTES ?? 512 * 1024 * 1024);
  if (!Number.isFinite(threshold) || threshold <= 0) {
    return { ok: true, freeBytes: null };
  }
  try {
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const stats = fs.statfsSync(targetDir);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(freeBytes) && freeBytes < threshold) {
      return { ok: false, freeBytes, threshold };
    }
    return { ok: true, freeBytes, threshold };
  } catch {
    // If statfsSync is unavailable on an exotic filesystem, do not block build
    return { ok: true, freeBytes: null };
  }
}

/**
 * Cleans up retired generations strictly based on their `retiredAt` timestamp
 * (the moment they stopped serving new queries), NOT the SQLite file's `mtime`.
 */
export function cleanupOldGenerations(scope, options = {}) {
  const rootDir = options.rootDir || getSearchIndexRootDir();
  const retentionMs = options.retentionMs ?? 20 * 60 * 1000;
  const nowMs = options.nowMs ?? Date.now();
  const dir = getBucketIndexDir(scope, rootDir);
  if (!fs.existsSync(dir)) return 0;

  const manifestPath = path.join(dir, "manifest.json");
  const manifest = readJsonSafe(manifestPath);
  const activeGen = manifest?.activeGeneration;
  const retiredList = Array.isArray(manifest?.retiredGenerations)
    ? manifest.retiredGenerations
    : [];
  const retiredMap = new Map(
    retiredList
      .filter((r) => r && typeof r.generation === "string" && r.retiredAt)
      .map((r) => [r.generation, Date.parse(r.retiredAt)])
  );

  let removed = 0;
  const keptRetired = [];

  for (const entry of fs.readdirSync(dir)) {
    if (!/^generation-\d+\.sqlite$/.test(entry)) continue;
    const genName = entry.replace(/\.sqlite$/, "");
    if (genName === activeGen) continue;

    const fullPath = path.join(dir, entry);
    const retiredAtMs = retiredMap.get(genName);

    if (retiredAtMs !== undefined && Number.isFinite(retiredAtMs)) {
      if (nowMs - retiredAtMs >= retentionMs) {
        try {
          fs.unlinkSync(fullPath);
          removed += 1;
        } catch {
          keptRetired.push({ generation: genName, retiredAt: new Date(retiredAtMs).toISOString() });
        }
      } else {
        keptRetired.push({ generation: genName, retiredAt: new Date(retiredAtMs).toISOString() });
      }
    } else {
      // Untracked orphan generation file (e.g. legacy format before retiredAt): clean up conservatively
      try {
        const stat = fs.statSync(fullPath);
        if (nowMs - stat.mtimeMs >= retentionMs) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        // ignore
      }
    }
  }

  // Persist pruned retiredGenerations list if manifest existed and changed
  if (manifest && Array.isArray(manifest.retiredGenerations)) {
    const prevJson = JSON.stringify(manifest.retiredGenerations);
    const nextJson = JSON.stringify(keptRetired);
    if (prevJson !== nextJson) {
      writeJsonAtomic(manifestPath, {
        ...manifest,
        retiredGenerations: keptRetired,
      });
    }
  }

  return removed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Full-generation index builder with:
 * - Pre-build & pre-publish physical bucket identity verification hook (`verifyBucketIdentity`)
 * - Disk space pre-check (`minFreeBytes`)
 * - Race-free atomic `dirty.json` claiming (`dirty.inprogress.json`)
 * - `retiredAt`-based generation retention tracking in `manifest.json`
 */
export async function buildBucketIndexGeneration(scope, s3Client, options = {}) {
  const rootDir = options.rootDir || getSearchIndexRootDir();
  const s3BucketName = options.bucketName;
  if (!s3BucketName) throw new Error("bucketName is required to build index");

  const listRequestsPerSecond = Math.max(
    0.5,
    Number(options.listRequestsPerSecond ?? process.env.SEARCH_INDEX_LIST_REQUESTS_PER_SECOND ?? 5)
  );
  const minIntervalMs = Math.floor(1000 / listRequestsPerSecond);
  const retentionMs = options.retentionMs ?? 20 * 60 * 1000;
  const signal = options.signal;
  const verifyBucketIdentity = options.verifyBucketIdentity;

  const dir = getBucketIndexDir(scope, rootDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const releaseLock = acquireBuildLock(dir);
  if (!releaseLock) {
    return { skipped: true, reason: "LOCKED" };
  }

  const existingManifest = readJsonSafe(path.join(dir, "manifest.json"));
  const hasPrevious = Boolean(
    existingManifest?.activeGeneration &&
      fs.existsSync(path.join(dir, `${existingManifest.activeGeneration}.sqlite`))
  );
  const scanStartedAt = new Date().toISOString();
  const tmpDbPath = path.join(dir, "build.tmp.sqlite");

  const updateStatus = (state, extra = {}) => {
    writeJsonAtomic(path.join(dir, "status.json"), {
      state,
      updatedAt: new Date().toISOString(),
      ...extra,
    });
  };

  // Atomically claim any pending dirty marker BEFORE scanning so mid-build updates are never lost
  const claimedDirty = claimDirtyMarker(dir);

  let db = null;
  try {
    // 1. Verify physical bucket identity BEFORE starting build
    if (typeof verifyBucketIdentity === "function") {
      await verifyBucketIdentity("pre-build");
    }

    // 2. Verify sufficient free disk space before creating build.tmp.sqlite
    const spaceCheck = checkAvailableDiskSpace(dir, options.minFreeBytes);
    if (!spaceCheck.ok) {
      throw new Error(
        `Insufficient disk space for index build: ${spaceCheck.freeBytes} bytes free, require at least ${spaceCheck.threshold} bytes`
      );
    }

    updateStatus(hasPrevious ? "refreshing" : "building", {
      scanStartedAt,
      indexedObjects: 0,
      lastError: null,
    });

    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const p = tmpDbPath + suffix;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }

    db = new DatabaseSync(tmpDbPath);
    db.exec(`
      PRAGMA synchronous = OFF;
      PRAGMA journal_mode = OFF;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -64000;

      CREATE TABLE objects (
        id INTEGER PRIMARY KEY,
        key TEXT NOT NULL UNIQUE COLLATE BINARY,
        filename_folded TEXT NOT NULL,
        size INTEGER NOT NULL,
        last_modified INTEGER NOT NULL,
        etag TEXT
      );

      CREATE VIRTUAL TABLE objects_fts USING fts5(
        filename_folded,
        content='objects',
        content_rowid='id',
        tokenize='trigram case_sensitive 1'
      );
    `);

    const insertStmt = db.prepare(
      "INSERT OR REPLACE INTO objects (key, filename_folded, size, last_modified, etag) VALUES (?, ?, ?, ?, ?)"
    );

    let continuationToken = undefined;
    let indexedObjects = 0;
    let pagesFetched = 0;
    let lastRequestAt = 0;
    let lastKey = null;
    let isKeyOrderMonotonic = true;

    while (true) {
      if (signal?.aborted) {
        throw new Error("Index build aborted");
      }

      if (pagesFetched > 0 && minIntervalMs > 0) {
        const elapsed = Date.now() - lastRequestAt;
        if (elapsed < minIntervalMs) {
          await sleep(minIntervalMs - elapsed);
        }
      }

      lastRequestAt = Date.now();
      const pageTimeout = AbortSignal.timeout(30_000);
      const pageSignal = signal ? AbortSignal.any([signal, pageTimeout]) : pageTimeout;

      const page = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: s3BucketName,
          MaxKeys: 1000,
          ContinuationToken: continuationToken,
        }),
        { abortSignal: pageSignal }
      );
      pagesFetched += 1;

      const contents = page.Contents || [];
      if (contents.length > 0) {
        db.exec("BEGIN");
        try {
          for (const obj of contents) {
            const key = obj.Key;
            if (!key) continue;
            const filename = extractFilenameCore(key);
            if (filename === "") continue;

            if (lastKey !== null && compareUtf8KeysCore(key, lastKey) <= 0) {
              isKeyOrderMonotonic = false;
            }
            lastKey = key;

            const lastModMs = obj.LastModified ? obj.LastModified.getTime() : 0;
            insertStmt.run(
              key,
              foldNameCore(filename),
              obj.Size ?? 0,
              Number.isFinite(lastModMs) ? lastModMs : 0,
              obj.ETag ?? null
            );
            indexedObjects += 1;
          }
          db.exec("COMMIT");
        } catch (txErr) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore rollback error
          }
          throw txErr;
        }
      }

      if (pagesFetched % 25 === 0) {
        updateStatus(hasPrevious ? "refreshing" : "building", {
          scanStartedAt,
          indexedObjects,
          pagesFetched,
          lastError: null,
        });
      }

      if (!page.IsTruncated || !page.NextContinuationToken) {
        break;
      }
      continuationToken = page.NextContinuationToken;
    }

    // 3. Verify physical bucket identity AGAIN right before publishing
    if (typeof verifyBucketIdentity === "function") {
      await verifyBucketIdentity("pre-publish");
    }

    db.exec(`
      INSERT INTO objects_fts(objects_fts) VALUES('rebuild');
      INSERT INTO objects_fts(objects_fts) VALUES('optimize');
      PRAGMA optimize;
    `);
    db.close();
    db = null;

    const newGen = nextGenerationName(existingManifest?.activeGeneration);
    const finalDbPath = path.join(dir, `${newGen}.sqlite`);
    fs.renameSync(tmpDbPath, finalDbPath);
    try {
      fs.chmodSync(finalDbPath, 0o600);
    } catch {
      // chmod may be a no-op on Windows
    }

    const scanCompletedAt = new Date().toISOString();
    const retiredGenerations = Array.isArray(existingManifest?.retiredGenerations)
      ? [...existingManifest.retiredGenerations]
      : [];
    if (hasPrevious && existingManifest.activeGeneration !== newGen) {
      retiredGenerations.push({
        generation: existingManifest.activeGeneration,
        retiredAt: scanCompletedAt,
      });
    }

    const manifest = {
      activeGeneration: newGen,
      indexedObjects,
      scanStartedAt,
      scanCompletedAt,
      schemaVersion: SCHEMA_VERSION,
      isKeyOrderMonotonic,
      retiredGenerations,
    };

    // Atomic manifest publish
    writeJsonAtomic(path.join(dir, "manifest.json"), manifest);
    if (claimedDirty) {
      completeClaimedDirtyMarker(dir);
    }
    updateStatus("ready", {
      activeGeneration: newGen,
      indexedObjects,
      scanStartedAt,
      scanCompletedAt,
      lastError: null,
    });

    cleanupOldGenerations(scope, { rootDir, retentionMs });

    return {
      skipped: false,
      manifest,
      pagesFetched,
    };
  } catch (err) {
    try {
      db?.close();
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tmpDbPath)) fs.unlinkSync(tmpDbPath);
    } catch {
      // ignore
    }
    if (claimedDirty) {
      restoreClaimedDirtyMarker(dir);
    }
    updateStatus(hasPrevious ? "ready" : "failed", {
      lastError: err?.message || String(err),
      failedAt: new Date().toISOString(),
    });
    throw err;
  } finally {
    releaseLock();
  }
}

// --- Persistent single-in-flight Worker Thread pool for off-main-thread SQLite queries ---

export const DEFAULT_QUERY_WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require("node:worker_threads");
const { pathToFileURL } = require("node:url");
const corePromise = import(pathToFileURL(workerData.corePath).href);
parentPort.on("message", async (msg) => {
  const { id, options } = msg || {};
  try {
    const { querySearchIndex } = await corePromise;
    const result = querySearchIndex(options);
    parentPort.postMessage({ id, result });
  } catch (err) {
    parentPort.postMessage({
      id,
      result: {
        ok: false,
        reason: "INDEX_CORRUPT_OR_UNREADABLE",
        error: err && err.message ? err.message : String(err),
      },
    });
  }
});
`;

function defaultResolveCoreModulePath() {
  const cwd = process.cwd();
  const segments = ["src", "lib", "search-index-core.mjs"];
  const candidates = [
    path.join(cwd, ...segments),
    path.join(cwd, "..", "..", ...segments),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function defaultMakeError(message, status, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/**
 * Creates a single-in-flight persistent Worker Thread query pool with:
 * - bounded FIFO queue
 * - absolute enqueue-time deadline (no 16x queue wait accumulation)
 * - serialized worker.terminate() before respawning next worker (prevents thread pile-up)
 * - strict current-worker identity guard on error/exit (prevents error->exit double-handling
 *   from failing the next queued query, and handles unexpected exit(0) cleanly).
 */
export function createQueryWorkerPool(poolOptions = {}) {
  const resolveCorePath = poolOptions.resolveCorePath || defaultResolveCoreModulePath;
  const createWorker = typeof poolOptions.createWorker === "function" ? poolOptions.createWorker : null;
  const makeError = poolOptions.makeError || defaultMakeError;

  const state = {
    worker: null,
    terminating: null,
    nextId: 1,
    inFlight: null,
    queue: [],
    liveWorkerSet: new Set(),
    maxConcurrentWorkers: 0,
    spawnCount: 0,
  };

  function cleanupTask(task) {
    if (task.timer) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    if (task.signal && task.onAbort) {
      task.signal.removeEventListener("abort", task.onAbort);
      task.onAbort = undefined;
    }
  }

  function finishWorkerShutdown(worker, shouldDispatch = true) {
    if (!worker) {
      if (shouldDispatch && !state.terminating) {
        dispatchNext();
      }
      return state.terminating || Promise.resolve();
    }

    worker.removeAllListeners("message");
    worker.removeAllListeners("error");
    worker.removeAllListeners("exit");
    worker.on("error", () => {});

    const prev = state.terminating || Promise.resolve();
    const termPromise = prev
      .catch(() => {})
      .then(async () => {
        try {
          await worker.terminate();
        } catch {
          // ignore termination errors
        } finally {
          state.liveWorkerSet.delete(worker);
        }
      })
      .finally(() => {
        if (state.terminating === termPromise) {
          state.terminating = null;
          if (shouldDispatch) {
            dispatchNext();
          }
        }
      });

    state.terminating = termPromise;
    return termPromise;
  }

  function killCurrentWorker(shouldDispatch = true) {
    const w = state.worker;
    state.worker = null;
    return finishWorkerShutdown(w, shouldDispatch);
  }

  function ensureWorker() {
    if (state.worker) return state.worker;
    if (state.terminating) return null;

    const corePath = resolveCorePath();
    if (!corePath) return null;

    const worker = createWorker
      ? createWorker(corePath)
      : new Worker(DEFAULT_QUERY_WORKER_BOOTSTRAP, {
          eval: true,
          workerData: { corePath },
        });
    worker.unref();

    state.liveWorkerSet.add(worker);
    state.spawnCount += 1;
    if (state.liveWorkerSet.size > state.maxConcurrentWorkers) {
      state.maxConcurrentWorkers = state.liveWorkerSet.size;
    }

    let exited = false;

    worker.on("message", (msg) => {
      if (state.worker !== worker) return;
      const active = state.inFlight;
      if (!active || active.id !== msg?.id) return;
      state.inFlight = null;
      cleanupTask(active);
      if (!active.settled) {
        active.settled = true;
        active.resolve(msg.result);
      }
      dispatchNext();
    });

    const handleWorkerCrash = (reason) => {
      // Only handle events for the currently active worker instance so an old worker's
      // error -> exit sequence can never tear down a newly spawned worker or its inFlight task.
      if (state.worker !== worker) return;

      state.worker = null;
      const active = state.inFlight;
      if (active) {
        state.inFlight = null;
        cleanupTask(active);
        if (!active.settled) {
          active.settled = true;
          active.resolve({ ok: false, reason: "INDEX_WORKER_UNAVAILABLE", error: reason });
        }
      }

      if (!exited) {
        void finishWorkerShutdown(worker, true);
      } else {
        state.liveWorkerSet.delete(worker);
        dispatchNext();
      }
    };

    worker.on("error", (err) => {
      handleWorkerCrash(`Search index worker error: ${err?.message || String(err)}`);
    });

    worker.on("exit", (code) => {
      exited = true;
      state.liveWorkerSet.delete(worker);
      handleWorkerCrash(
        code !== 0
          ? `Search index worker exited with code ${code}`
          : "Search index worker exited unexpectedly with code 0"
      );
    });

    state.worker = worker;
    return worker;
  }

  function dispatchNext() {
    if (state.inFlight || state.terminating) return;

    while (state.queue.length > 0) {
      const next = state.queue.shift();
      if (next.settled) continue;

      if (next.signal?.aborted) {
        cleanupTask(next);
        next.settled = true;
        next.reject(makeError("Request aborted", 499, "ABORTED"));
        continue;
      }

      if (Date.now() >= next.deadline) {
        cleanupTask(next);
        next.settled = true;
        next.reject(makeError("Search index query timed out", 504, "INDEX_QUERY_TIMEOUT"));
        continue;
      }

      const worker = ensureWorker();
      if (!worker) {
        // Never fall back to synchronous main-thread SQLite execution; report unavailable so caller degrades to scan
        cleanupTask(next);
        next.settled = true;
        next.resolve({ ok: false, reason: "INDEX_WORKER_UNAVAILABLE" });
        continue;
      }

      state.inFlight = next;
      worker.postMessage({ id: next.id, options: next.options });
      return;
    }
  }

  function enqueue(options, { signal, timeoutMs = 5000, maxQueue = 16 } = {}) {
    if (signal?.aborted) {
      return Promise.reject(makeError("Request aborted", 499, "ABORTED"));
    }

    const totalActive = state.queue.length + (state.inFlight ? 1 : 0);
    if (totalActive >= maxQueue) {
      return Promise.reject(
        makeError("Search index query queue is busy; please retry shortly", 429, "INDEX_QUEUE_FULL")
      );
    }

    const effectiveTimeoutMs = Math.max(1, Number(timeoutMs) || 5000);
    const deadline = Date.now() + effectiveTimeoutMs;

    return new Promise((resolve, reject) => {
      const task = {
        id: state.nextId++,
        options,
        deadline,
        resolve,
        reject,
        signal,
        onAbort: undefined,
        timer: null,
        settled: false,
      };

      // Absolute deadline timer starts at ENQUEUE time so queued tasks cannot exceed timeoutMs total wait+exec
      task.timer = setTimeout(() => {
        if (task.settled) return;
        task.settled = true;
        cleanupTask(task);

        const qIdx = state.queue.indexOf(task);
        if (qIdx !== -1) {
          state.queue.splice(qIdx, 1);
          reject(makeError("Search index query timed out", 504, "INDEX_QUERY_TIMEOUT"));
          return;
        }

        if (state.inFlight === task) {
          state.inFlight = null;
          reject(makeError("Search index query timed out", 504, "INDEX_QUERY_TIMEOUT"));
          void killCurrentWorker(true);
        }
      }, effectiveTimeoutMs);
      task.timer.unref?.();

      const onAbort = () => {
        if (task.settled) return;
        task.settled = true;
        cleanupTask(task);

        const qIdx = state.queue.indexOf(task);
        if (qIdx !== -1) {
          state.queue.splice(qIdx, 1);
          reject(makeError("Request aborted", 499, "ABORTED"));
          return;
        }

        if (state.inFlight === task) {
          state.inFlight = null;
          reject(makeError("Request aborted", 499, "ABORTED"));
          void killCurrentWorker(true);
        }
      };

      if (signal) {
        task.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      state.queue.push(task);
      dispatchNext();
    });
  }

  async function shutdown() {
    while (state.queue.length > 0) {
      const task = state.queue.shift();
      if (!task.settled) {
        task.settled = true;
        cleanupTask(task);
        task.reject(makeError("Search index worker pool shut down", 503, "INDEX_WORKER_UNAVAILABLE"));
      }
    }
    if (state.inFlight) {
      const active = state.inFlight;
      state.inFlight = null;
      if (!active.settled) {
        active.settled = true;
        cleanupTask(active);
        active.reject(makeError("Search index worker pool shut down", 503, "INDEX_WORKER_UNAVAILABLE"));
      }
    }
    await killCurrentWorker(false);
  }

  function getStats() {
    return {
      liveWorkers: state.liveWorkerSet.size,
      maxConcurrentWorkers: state.maxConcurrentWorkers,
      spawnCount: state.spawnCount,
      queued: state.queue.length,
      hasInFlight: Boolean(state.inFlight),
      isTerminating: Boolean(state.terminating),
    };
  }

  return {
    enqueue,
    shutdown,
    getStats,
  };
}
