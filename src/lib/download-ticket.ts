import crypto from "node:crypto";
import { extractFilename } from "./s3-search";

export interface DownloadTicketRecord {
  id: string;
  bucket: string;
  key: string;
  etag?: string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  expectedBucketId?: string;
  createdAt: number;
  expiresAt: number;
}

const STORE_KEY = "__garageDownloadTicketStore" as const;
const MAX_TICKETS = 2000;
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes

interface TicketStore {
  tickets: Map<string, DownloadTicketRecord>;
  lastSweepAt: number;
}

function getTicketStore(): TicketStore {
  const g = globalThis as unknown as Record<string, TicketStore | undefined>;
  if (!g[STORE_KEY]) {
    g[STORE_KEY] = {
      tickets: new Map<string, DownloadTicketRecord>(),
      lastSweepAt: Date.now(),
    };
  }
  return g[STORE_KEY]!;
}

function sweepExpiredTickets(store: TicketStore, now: number): void {
  for (const [id, record] of store.tickets.entries()) {
    if (now >= record.expiresAt) {
      store.tickets.delete(id);
    }
  }
  store.lastSweepAt = now;
}

export function createDownloadTicket(
  params: Omit<DownloadTicketRecord, "id" | "createdAt" | "expiresAt">,
  ttlMs?: number
): { ticket: string; expiresAt: number } {
  const store = getTicketStore();
  const now = Date.now();

  if (now - store.lastSweepAt > 30_000 || store.tickets.size >= MAX_TICKETS) {
    sweepExpiredTickets(store, now);
  }

  // Evict oldest entries if still at capacity
  if (store.tickets.size >= MAX_TICKETS) {
    const excess = store.tickets.size - MAX_TICKETS + 1;
    let removed = 0;
    for (const oldestKey of store.tickets.keys()) {
      store.tickets.delete(oldestKey);
      removed += 1;
      if (removed >= excess) break;
    }
  }

  const effectiveTtl =
    ttlMs ??
    Math.max(30_000, Number(process.env.DOWNLOAD_TICKET_TTL_SECONDS || 300) * 1000);
  const id = crypto.randomBytes(32).toString("base64url");
  const expiresAt = now + (Number.isFinite(effectiveTtl) ? effectiveTtl : DEFAULT_TTL_MS);

  store.tickets.set(id, {
    ...params,
    id,
    createdAt: now,
    expiresAt,
  });

  return { ticket: id, expiresAt };
}

export function getDownloadTicket(id: string): DownloadTicketRecord | null {
  if (!id || typeof id !== "string" || id.length < 16 || id.length > 128) {
    return null;
  }
  const store = getTicketStore();
  const record = store.tickets.get(id);
  if (!record) return null;

  if (Date.now() >= record.expiresAt) {
    store.tickets.delete(id);
    return null;
  }
  return record;
}

export function revokeDownloadTicket(id: string): void {
  getTicketStore().tickets.delete(id);
}

export function clearDownloadTicketsForTest(): void {
  getTicketStore().tickets.clear();
}

/**
 * Builds a safe RFC 5987 Content-Disposition attachment header.
 * Handles Unicode, quotes, spaces, %, #, newlines, and path separators safely.
 */
export function buildContentDisposition(objectKey: string): string {
  const rawName = extractFilename(objectKey) || "download";
  // Strip CR/LF/control chars and sanitize ASCII fallback
  const cleaned = rawName.replace(/[\r\n\0]/g, "_");
  const asciiFallback = cleaned
    .replace(/[^\x20-\x7E]/g, "_")
    .replace(/["\\;]/g, "_")
    .trim() || "download";

  // RFC 5987 percent-encoding for UTF-8 filename*
  const encodedUtf8 = encodeURIComponent(cleaned).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );

  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}
