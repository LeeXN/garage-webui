import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
 * Computes an exclusive upper bound string for UTF-8 / COLLATE BINARY prefix range scans.
 * Every string starting with `prefix` satisfies `s >= prefix && s < upperBound`.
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
 * Prevents any FTS5 operator injection (AND, OR, NEAR, column filters, quotes).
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
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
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

export function writeDirtyMarker(scope, reason, rootDir = getSearchIndexRootDir()) {
  const dir = getBucketIndexDir(scope, rootDir);
  const payload = {
    requestedAt: new Date().toISOString(),
    reason: reason || "manual",
  };
  writeJsonAtomic(path.join(dir, "dirty.json"), payload);
  return payload;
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
  const configured =
    options.configured ??
    (Boolean(manifest) || Boolean(statusFile) || isBucketConfiguredForIndex(scope.bucketId, env.SEARCH_INDEX_CONFIG_FILE));

  if (!configured && !manifest && !statusFile) {
    return {
      enabled: true,
      state: "disabled",
      activeGeneration: null,
      indexedObjects: 0,
      updatedAt: null,
      lastError: null,
      dirty,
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
  if (statusFile?.state === "building" && !hasValidManifest) {
    state = "building";
  } else if (statusFile?.state === "refreshing" && hasValidManifest) {
    state = "refreshing";
  } else if (statusFile?.state === "failed" && !hasValidManifest) {
    state = "failed";
  } else if (hasValidManifest) {
    state = isStale ? "stale" : "ready";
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
 * Supports:
 * - >= 3 Unicode code points: FTS5 trigram + O(limit) rowid keyset pagination (no temp sort!)
 * - < 3 Unicode code points: bounded row-window instr() scan with continuation cursor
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
      // Check for stale lock (> 6 hours old or dead PID)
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

export function cleanupOldGenerations(scope, options = {}) {
  const rootDir = options.rootDir || getSearchIndexRootDir();
  const retentionMs = options.retentionMs ?? 20 * 60 * 1000; // 20 minutes (> 15 min cursor TTL)
  const dir = getBucketIndexDir(scope, rootDir);
  if (!fs.existsSync(dir)) return 0;

  const manifest = readJsonSafe(path.join(dir, "manifest.json"));
  const activeGen = manifest?.activeGeneration;
  let removed = 0;

  for (const entry of fs.readdirSync(dir)) {
    if (!/^generation-\d+\.sqlite$/.test(entry)) continue;
    const genName = entry.replace(/\.sqlite$/, "");
    if (genName === activeGen) continue;
    const fullPath = path.join(dir, entry);
    try {
      const stat = fs.statSync(fullPath);
      if (Date.now() - stat.mtimeMs >= retentionMs) {
        fs.unlinkSync(fullPath);
        removed += 1;
      }
    } catch {
      // ignore
    }
  }
  return removed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Full-generation index builder.
 * Streams ListObjectsV2 pages with rate limiting into `build.tmp.sqlite` in 1000-row transactions,
 * builds FTS5 trigram index, and atomically publishes `generation-NNNNNN.sqlite` + `manifest.json`.
 * Never corrupts or overwrites the active generation on failure or crash.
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

  let db = null;
  try {
    updateStatus(hasPrevious ? "refreshing" : "building", {
      scanStartedAt,
      indexedObjects: 0,
      lastError: null,
    });

    // Clean any leftover temp DB from an aborted prior run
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
      const page = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: s3BucketName,
          MaxKeys: 1000,
          ContinuationToken: continuationToken,
        }),
        signal ? { abortSignal: signal } : undefined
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
            if (filename === "") continue; // Skip directory markers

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

    // Build and optimize FTS5 trigram index in one pass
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
    const manifest = {
      activeGeneration: newGen,
      indexedObjects,
      scanStartedAt,
      scanCompletedAt,
      schemaVersion: SCHEMA_VERSION,
      isKeyOrderMonotonic,
    };

    // Atomic manifest publish
    writeJsonAtomic(path.join(dir, "manifest.json"), manifest);
    clearDirtyMarker(scope, rootDir);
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
    updateStatus(hasPrevious ? "ready" : "failed", {
      lastError: err?.message || String(err),
      failedAt: new Date().toISOString(),
    });
    throw err;
  } finally {
    releaseLock();
  }
}
