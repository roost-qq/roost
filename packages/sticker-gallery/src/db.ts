// SPDX-License-Identifier: MPL-2.0
/**
 * SQLite index for the sticker gallery (accessed only through `host.sql`).
 * The index is metadata only: image bytes live in `files.store@1` blobs and
 * the `sha256` uniqueness constraint backs content-level dedupe.
 */
import type { FileRef, HostApi, HostDatabase } from "@roost/sdk";
import { deriveScopeId, deriveSenderId, isHashedSenderId } from "./privacy.js";
import {
  STICKER_GALLERY_SCHEMA_VERSION,
  type StickerEntry,
  type StickerSource,
} from "./types.js";
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sticker_gallery_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sticker_gallery_entries (
  id TEXT PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  platform TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  sender_id TEXT,
  message_id TEXT,
  collected_at INTEGER NOT NULL,
  tags_json TEXT,
  category TEXT,
  annotations_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_sticker_gallery_collected_at
  ON sticker_gallery_entries (collected_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_sticker_gallery_source
  ON sticker_gallery_entries (platform, bot_id, scope_id);
`;
interface EntryRow {
  id: string;
  ref: string;
  sha256: string;
  filename: string;
  content_type: string;
  size: number;
  width: number;
  height: number;
  platform: string;
  bot_id: string;
  scope_id: string;
  sender_id: string | null;
  message_id: string | null;
  collected_at: number;
  tags_json: string | null;
  category: string | null;
  annotations_json: string | null;
}
export interface GalleryFilter {
  since?: number;
  platform?: string;
  botId?: string;
  scopeId?: string;
  senderId?: string;
  category?: string;
  tag?: string;
}
export interface StickerInsertRecord {
  id: string;
  ref: FileRef;
  sha256: string;
  filename: string;
  contentType: string;
  size: number;
  width: number;
  height: number;
  source: StickerSource;
  collectedAt: number;
}
export interface GalleryIndex {
  getBySha(sha256: string): StickerEntry | undefined;
  getByRef(ref: string): StickerEntry | undefined;
  totals(): { entries: number; bytes: number };
  countCollectedSince(cutoff: number): number;
  insert(record: StickerInsertRecord): void;
  deleteById(id: string): boolean;
  list(filter: GalleryFilter, limit: number, offset: number): { entries: StickerEntry[]; total: number };
  listForClear(filter: GalleryFilter): StickerEntry[];
}
/** Serializes async index-mutating tasks (commit, remove, clear). */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}
function parseTags(raw: string | null): string[] | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    if (parsed.some((item) => typeof item !== "string")) return undefined;
    return parsed as string[];
  } catch {
    return undefined;
  }
}
function parseAnnotations(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object") return undefined;
    if (parsed === null) return undefined;
    if (Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
function sourceFromRow(row: EntryRow): StickerSource {
  const source: StickerSource = { platform: row.platform, botId: row.bot_id, scopeId: row.scope_id };
  if (row.sender_id !== null) source.senderId = row.sender_id;
  if (row.message_id !== null) source.messageId = row.message_id;
  return source;
}
function rowToEntry(row: EntryRow): StickerEntry {
  const entry: StickerEntry = {
    id: row.id, ref: row.ref as FileRef, sha256: row.sha256, filename: row.filename,
    contentType: row.content_type, size: Number(row.size), width: Number(row.width),
    height: Number(row.height), source: sourceFromRow(row), collectedAt: Number(row.collected_at),
  };
  const tags = parseTags(row.tags_json);
  if (tags !== undefined) entry.tags = tags;
  if (row.category !== null) entry.category = row.category;
  const annotations = parseAnnotations(row.annotations_json);
  if (annotations !== undefined) entry.annotations = annotations;
  return entry;
}
interface FilterSpec {
  key: keyof GalleryFilter;
  sql: string;
  transform?: (value: unknown) => unknown;
}
const FILTER_SPECS: readonly FilterSpec[] = [
  { key: "since", sql: "collected_at >= ?" },
  { key: "platform", sql: "platform = ?" },
  { key: "botId", sql: "bot_id = ?" },
  { key: "scopeId", sql: "scope_id = ?" },
  { key: "senderId", sql: "sender_id = ?" },
  { key: "category", sql: "category = ?" },
  { key: "tag", sql: "tags_json LIKE ?", transform: (value) => `%${JSON.stringify(value)}%` },
];
function buildWhere(filter: GalleryFilter): { clause: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const spec of FILTER_SPECS) {
    const value = filter[spec.key];
    if (value === undefined) continue;
    parts.push(spec.sql);
    params.push(spec.transform ? spec.transform(value) : value);
  }
  const clause = parts.length === 0 ? "" : ` WHERE ${parts.join(" AND ")}`;
  return { clause, params };
}
function readSchemaVersion(db: HostDatabase): string | undefined {
  const table = db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sticker_gallery_meta'",
  );
  if (table === undefined) return undefined;
  return db.get<{ value: string }>(
    "SELECT value FROM sticker_gallery_meta WHERE key = 'schema_version'",
  )?.value;
}
function tableExists(db: HostDatabase, name: string): boolean {
  return db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    [name],
  ) !== undefined;
}
function countRows(db: HostDatabase, table: string): number {
  const row = db.get<{ count: number | bigint }>(`SELECT COUNT(*) AS count FROM ${table}`);
  return Number(row?.count ?? 0);
}
interface LegacyRow {
  id: string;
  platform: string;
  bot_id: string;
  scope_id: string;
  sender_id: string | null;
}
function migrateGalleryV1(db: HostDatabase, host: HostApi): void {
  db.exec("PRAGMA secure_delete = ON");
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.all<LegacyRow>(
      "SELECT id, platform, bot_id, scope_id, sender_id FROM sticker_gallery_entries",
    );
    for (const row of rows) {
      const scope = deriveScopeId(host, row.scope_id);
      const sender = row.sender_id === null || isHashedSenderId(row.sender_id)
        ? row.sender_id
        : deriveSenderId(host, row.platform, row.bot_id, row.sender_id);
      db.run(
        "UPDATE sticker_gallery_entries SET scope_id = ?, sender_id = ? WHERE id = ?",
        [scope, sender, row.id],
      );
    }
    db.run("UPDATE sticker_gallery_meta SET value = ? WHERE key = 'schema_version'", [
      String(STICKER_GALLERY_SCHEMA_VERSION),
    ]);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original error */ }
    throw error;
  }
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch { /* logical migration already committed; scrub is best-effort */ }
}
function assertKnownVersion(version: string | undefined): void {
  if (version === undefined) return;
  if (version === "1") return;
  if (version === String(STICKER_GALLERY_SCHEMA_VERSION)) return;
  throw new Error("sticker-gallery: unsupported gallery index schema version");
}
function assertVersionForExistingRows(db: HostDatabase, version: string | undefined): void {
  if (version !== undefined) return;
  if (!tableExists(db, "sticker_gallery_entries")) return;
  if (countRows(db, "sticker_gallery_entries") === 0) return;
  throw new Error("sticker-gallery: missing gallery index schema version");
}
/** Creates or migrates the gallery index schema; rejects unknown future versions without writes. */
export function ensureStickerGallerySchema(db: HostDatabase, host: HostApi): void {
  const version = readSchemaVersion(db);
  assertKnownVersion(version);
  assertVersionForExistingRows(db, version);
  db.exec(SCHEMA_SQL);
  if (version === undefined) {
    db.run("INSERT INTO sticker_gallery_meta (key, value) VALUES ('schema_version', ?)", [String(STICKER_GALLERY_SCHEMA_VERSION)]);
    return;
  }
  if (version === "1") migrateGalleryV1(db, host);
}
const SELECT_COLUMNS = [
  "id", "ref", "sha256", "filename", "content_type", "size", "width", "height",
  "platform", "bot_id", "scope_id", "sender_id", "message_id", "collected_at",
  "tags_json", "category", "annotations_json",
].join(", ");
export function createGalleryIndex(db: HostDatabase): GalleryIndex {
  return {
    getBySha(sha256: string): StickerEntry | undefined {
      const row = db.get<EntryRow>(`SELECT ${SELECT_COLUMNS} FROM sticker_gallery_entries WHERE sha256 = ?`, [sha256]);
      return row === undefined ? undefined : rowToEntry(row);
    },
    getByRef(ref: string): StickerEntry | undefined {
      const row = db.get<EntryRow>(`SELECT ${SELECT_COLUMNS} FROM sticker_gallery_entries WHERE ref = ?`, [ref]);
      return row === undefined ? undefined : rowToEntry(row);
    },
    totals(): { entries: number; bytes: number } {
      const row = db.get<{ count: number | bigint; bytes: number | bigint | null }>(
        "SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM sticker_gallery_entries",
      );
      return { entries: Number(row?.count ?? 0), bytes: Number(row?.bytes ?? 0) };
    },
    countCollectedSince(cutoff: number): number {
      const row = db.get<{ count: number | bigint }>(
        "SELECT COUNT(*) AS count FROM sticker_gallery_entries WHERE collected_at > ?",
        [cutoff],
      );
      return Number(row?.count ?? 0);
    },
    insert(record: StickerInsertRecord): void {
      db.run(
        `INSERT INTO sticker_gallery_entries (${SELECT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
        [
          record.id, record.ref, record.sha256, record.filename, record.contentType, record.size,
          record.width, record.height, record.source.platform, record.source.botId, record.source.scopeId,
          record.source.senderId ?? null, record.source.messageId ?? null, record.collectedAt,
        ],
      );
    },
    deleteById(id: string): boolean {
      const result = db.run("DELETE FROM sticker_gallery_entries WHERE id = ?", [id]);
      return result.changes > 0;
    },
    list(filter: GalleryFilter, limit: number, offset: number): { entries: StickerEntry[]; total: number } {
      const where = buildWhere(filter);
      const countRow = db.get<{ count: number | bigint }>(
        `SELECT COUNT(*) AS count FROM sticker_gallery_entries${where.clause}`,
        where.params,
      );
      const rows = db.all<EntryRow>(
        `SELECT ${SELECT_COLUMNS} FROM sticker_gallery_entries${where.clause} ORDER BY collected_at DESC, id ASC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { entries: rows.map(rowToEntry), total: Number(countRow?.count ?? 0) };
    },
    listForClear(filter: GalleryFilter): StickerEntry[] {
      const where = buildWhere(filter);
      const rows = db.all<EntryRow>(
        `SELECT ${SELECT_COLUMNS} FROM sticker_gallery_entries${where.clause} ORDER BY collected_at ASC, id ASC`,
        where.params,
      );
      return rows.map(rowToEntry);
    },
  };
}
