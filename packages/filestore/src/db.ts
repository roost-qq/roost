// SPDX-License-Identifier: MPL-2.0
/**
 * SQLite schema migrations and parameterized queries (naming.md `<module>_<name>` tables:
 * `filestore_file`/`filestore_asset`/`filestore_usage` + `filestore_blocklist`).
 * SQL helpers never self-wrap in transactions (callers use `withTransaction`, sync only).
 */
import type { HostDatabase } from "@roost/sdk";
import type { FileMeta, FileRef, KindStats } from "@roost/sdk";
import { assignOptional } from "./config.js";
export const FILESTORE_SCHEMA_VERSION = 1;
export const FILESTORE_MODULE_NAME = "filestore";
const MIGRATIONS_TABLE = "roost_schema_migrations";
const DEFAULT_MAX_ROWS = 100_000;
const VIEW_COLS = "a.id AS id, a.kind AS kind, a.filename AS filename, a.content_type AS content_type, a.sha256 AS sha256, a.owner AS owner, a.scope_id AS scope_id, a.meta AS meta, a.quarantined AS quarantined, a.quarantine_reason AS quarantine_reason, a.created_at AS created_at, f.size AS size, f.last_access_at AS last_access_at, (SELECT COUNT(*) FROM filestore_usage u WHERE u.asset_id = a.id) AS usage_count";
const VIEW_FROM = " FROM filestore_asset a JOIN filestore_file f ON f.sha256 = a.sha256 ";
const VIEW_SELECT = `SELECT ${VIEW_COLS}${VIEW_FROM}`;
const SCHEMA_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS filestore_file (sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, created_at INTEGER NOT NULL, last_access_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS filestore_asset (id TEXT PRIMARY KEY, kind TEXT NOT NULL, filename TEXT, content_type TEXT NOT NULL, sha256 TEXT NOT NULL REFERENCES filestore_file(sha256) ON DELETE RESTRICT, owner TEXT NOT NULL, scope_id TEXT, created_by TEXT NOT NULL, meta TEXT, quarantined INTEGER NOT NULL DEFAULT 0, quarantine_reason TEXT, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS filestore_usage (owner TEXT NOT NULL, ref_kind TEXT NOT NULL, ref_id TEXT NOT NULL, asset_id TEXT NOT NULL REFERENCES filestore_asset(id) ON DELETE RESTRICT, created_at INTEGER NOT NULL, PRIMARY KEY (owner, ref_kind, ref_id, asset_id))",
  "CREATE TABLE IF NOT EXISTS filestore_blocklist (sha256 TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_filestore_asset_sha256 ON filestore_asset(sha256)",
  "CREATE INDEX IF NOT EXISTS idx_filestore_asset_kind_created ON filestore_asset(kind, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_filestore_asset_owner ON filestore_asset(owner)",
  "CREATE INDEX IF NOT EXISTS idx_filestore_asset_scope ON filestore_asset(scope_id)",
  "CREATE INDEX IF NOT EXISTS idx_filestore_usage_asset ON filestore_usage(asset_id)",
  `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (module TEXT PRIMARY KEY, version INTEGER NOT NULL)`,
];
export interface AssetRecord {
  id: FileRef; kind: string; filename?: string; contentType: string; sha256: string; owner: string; scopeId?: string; meta?: FileMeta;
  quarantined: boolean; createdAt: number; size: number; lastAccessAt: number; usageCount: number;
}
export interface SweepCandidateRow { id: FileRef; kind: string; sha256: string; owner: string; size: number; createdAt: number; quarantined: boolean }
export interface QuarantinedAssetInfo { id: FileRef; kind: string; owner: string }
export interface AssetQueryFilter {
  kind?: string; olderThan?: number; limit?: number; includeQuarantined?: boolean; after?: { createdAt: number; id: string }; filterOwner?: string; visibleOwner?: string; allowedKinds?: readonly string[];
}
export function withTransaction<T>(db: HostDatabase, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original failure */ }
    throw error;
  }
}
const num = (row: Record<string, unknown> | undefined, key: string): number => {
  const v = row?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
};
const tableExists = (db: HostDatabase, name: string): boolean =>
  db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]) !== undefined;
const readUserVersion = (db: HostDatabase): number => num(db.get<Record<string, unknown>>("PRAGMA user_version"), "user_version");
const nullToUndef = (v: unknown): unknown => (v === null ? undefined : v);
const isVersionNewer = (v: number | undefined): boolean => v !== undefined && v > FILESTORE_SCHEMA_VERSION;
function readModuleVersion(db: HostDatabase): number | undefined {
  if (!tableExists(db, MIGRATIONS_TABLE)) return undefined;
  const row = db.get<{ version?: number }>(`SELECT version FROM ${MIGRATIONS_TABLE} WHERE module = ?`, [FILESTORE_MODULE_NAME]);
  return typeof row?.version === "number" ? row.version : undefined;
}
function assertSupportedVersion(db: HostDatabase): void {
  const newer = isVersionNewer(readModuleVersion(db)) || isVersionNewer(readUserVersion(db));
  if (newer) throw new Error("filestore: database schema version is newer than supported version; original file preserved");
}
export function ensureFileStoreSchema(db: HostDatabase, busyTimeoutMs: number): void {
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  if (db.get<{ foreign_keys?: number }>("PRAGMA foreign_keys")?.foreign_keys !== 1) throw new Error("filestore: SQLite foreign_keys could not be enabled");
  withTransaction(db, () => {
    assertSupportedVersion(db);
    SCHEMA_STATEMENTS.forEach((sql) => db.exec(sql));
    db.run(`INSERT INTO ${MIGRATIONS_TABLE}(module, version) VALUES (?, ?) ON CONFLICT(module) DO UPDATE SET version = excluded.version`, [FILESTORE_MODULE_NAME, FILESTORE_SCHEMA_VERSION]);
    if (readUserVersion(db) < FILESTORE_SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${FILESTORE_SCHEMA_VERSION}`);
  });
}
const isMetaPlainObj = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);
function parseMetaColumn(raw: unknown): FileMeta | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const m: unknown = JSON.parse(raw);
    return isMetaPlainObj(m) ? (m as FileMeta) : undefined;
  } catch { return undefined; }
}
function toAssetRecord(row: Record<string, unknown>): AssetRecord {
  const out: AssetRecord = {
    id: row.id as FileRef, kind: row.kind as string, contentType: row.content_type as string, sha256: row.sha256 as string, owner: row.owner as string,
    quarantined: Number(row.quarantined) === 1, createdAt: Number(row.created_at), size: Number(row.size), lastAccessAt: Number(row.last_access_at), usageCount: Number(row.usage_count),
  };
  assignOptional(out, "filename", nullToUndef(row.filename));
  assignOptional(out, "scopeId", nullToUndef(row.scope_id));
  assignOptional(out, "meta", parseMetaColumn(row.meta));
  return out;
}
export const getAssetById = (db: HostDatabase, id: string): AssetRecord | undefined => {
  const row = db.get<Record<string, unknown>>(`${VIEW_SELECT} WHERE a.id = ?`, [id]);
  return row === undefined ? undefined : toAssetRecord(row);
};
export const isShaBlacklisted = (db: HostDatabase, sha256: string): boolean =>
  db.get("SELECT sha256 FROM filestore_blocklist WHERE sha256 = ?", [sha256]) !== undefined;
interface InsertAssetInput {
  id: string; kind: string; filename?: string; contentType: string; sha256: string; size: number; owner: string; scopeId?: string; metaJson: string | null; now: number;
}
/** Inserts/reuses `file` and inserts `asset`. Caller MUST wrap in `withTransaction`. */
export function insertFileAndAsset(db: HostDatabase, input: InsertAssetInput): boolean {
  const existed = db.get("SELECT sha256 FROM filestore_file WHERE sha256 = ?", [input.sha256]) !== undefined;
  db.run("INSERT INTO filestore_file(sha256, size, created_at, last_access_at) VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET last_access_at = excluded.last_access_at",
    [input.sha256, input.size, input.now, input.now]);
  const createdBy = JSON.stringify(input.scopeId === undefined ? { owner: input.owner } : { owner: input.owner, scopeId: input.scopeId });
  db.run("INSERT INTO filestore_asset(id, kind, filename, content_type, sha256, owner, scope_id, created_by, meta, quarantined, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)",
    [input.id, input.kind, input.filename ?? null, input.contentType, input.sha256, input.owner, input.scopeId ?? null, createdBy, input.metaJson, input.now]);
  return existed;
}
export const touchFileAccess = (db: HostDatabase, sha256: string, now: number): void => {
  db.run("UPDATE filestore_file SET last_access_at = ? WHERE sha256 = ?", [now, sha256]);
};
export const retainUsageRow = (db: HostDatabase, input: { owner: string; refKind: string; refId: string; assetId: string; now: number }): number =>
  db.run(
    "INSERT INTO filestore_usage(owner, ref_kind, ref_id, asset_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner, ref_kind, ref_id, asset_id) DO NOTHING",
    [input.owner, input.refKind, input.refId, input.assetId, input.now],
  ).changes;
export const releaseUsageRow = (db: HostDatabase, input: { owner: string; refKind: string; refId: string; assetId: string }): number =>
  db.run("DELETE FROM filestore_usage WHERE owner = ? AND ref_kind = ? AND ref_id = ? AND asset_id = ?", [input.owner, input.refKind, input.refId, input.assetId]).changes;
export interface UsageQueryFilter { owner?: string; allowedRefKinds?: readonly string[] }
function usageWhere(assetId: string, filter: UsageQueryFilter): { clause: string; params: unknown[] } {
  const parts = ["asset_id = ?"];
  const params: unknown[] = [assetId];
  if (filter.owner !== undefined) { parts.push("owner = ?"); params.push(filter.owner); }
  if (filter.allowedRefKinds !== undefined) {
    if (filter.allowedRefKinds.length === 0) parts.push("1 = 0");
    else { parts.push(`ref_kind IN (${filter.allowedRefKinds.map(() => "?").join(", ")})`); params.push(...filter.allowedRefKinds); }
  }
  return { clause: parts.join(" AND "), params };
}
export const listUsagesForAsset = (db: HostDatabase, assetId: string, filter: UsageQueryFilter = {}): Array<{ refKind: string; refId: string }> => {
  const { clause, params } = usageWhere(assetId, filter);
  return db.all<{ ref_kind: string; ref_id: string }>(`SELECT ref_kind, ref_id FROM filestore_usage WHERE ${clause} ORDER BY ref_kind ASC, ref_id ASC`, params)
    .map((r) => ({ refKind: r.ref_kind, refId: r.ref_id }));
};
/** Caller wraps in `withTransaction`. Returns newly quarantined assets for event emission. */
export function applyShaQuarantine(db: HostDatabase, input: { sha256: string; reason: string; now: number; blockHash: boolean }): QuarantinedAssetInfo[] {
  const fresh = db.all<{ id: string; kind: string; owner: string }>("SELECT id, kind, owner FROM filestore_asset WHERE sha256 = ? AND quarantined = 0", [input.sha256]);
  if (input.blockHash) {
    db.run("INSERT INTO filestore_blocklist(sha256, reason, created_at) VALUES (?, ?, ?) ON CONFLICT(sha256) DO NOTHING", [input.sha256, input.reason, input.now]);
  }
  db.run("UPDATE filestore_asset SET quarantined = 1, quarantine_reason = COALESCE(quarantine_reason, ?) WHERE sha256 = ?", [input.reason, input.sha256]);
  return fresh.map((r) => ({ id: r.id as FileRef, kind: r.kind, owner: r.owner }));
}
interface ClausePart { sql: string; params: unknown[] }
const eqPart = (sql: string, value: unknown): ClausePart | undefined => (value === undefined ? undefined : { sql, params: [value] });
const isPresent = <T>(v: T | undefined): v is T => v !== undefined;
const hasKindList = (k?: readonly string[]): k is readonly string[] => k !== undefined && k.length > 0;
function visibilityPart(filter: AssetQueryFilter): ClausePart | undefined {
  const unrestricted = filter.visibleOwner === undefined || filter.allowedKinds === undefined;
  if (unrestricted) return undefined;
  const ownerAlt = filter.visibleOwner === undefined ? undefined : { sql: "a.owner = ?", params: [filter.visibleOwner] };
  const kindAlt = hasKindList(filter.allowedKinds) ? { sql: `a.kind IN (${filter.allowedKinds.map(() => "?").join(", ")})`, params: [...filter.allowedKinds] } : undefined;
  const alts = [ownerAlt, kindAlt].filter(isPresent);
  if (alts.length === 0) return { sql: "1 = 0", params: [] };
  return { sql: `(${alts.map((p) => p.sql).join(" OR ")})`, params: alts.flatMap((p) => p.params) };
}
function buildListWhere(filter: AssetQueryFilter): { clause: string; params: unknown[] } {
  const afterPart: ClausePart | undefined = filter.after === undefined
    ? undefined
    : { sql: "(a.created_at > ? OR (a.created_at = ? AND a.id > ?))", params: [filter.after.createdAt, filter.after.createdAt, filter.after.id] };
  const ownerPart = filter.filterOwner !== undefined ? eqPart("a.owner = ?", filter.filterOwner) : visibilityPart(filter);
  const parts = [
    { sql: "1 = 1", params: [] as unknown[] },
    eqPart("a.kind = ?", filter.kind), eqPart("a.created_at < ?", filter.olderThan), afterPart, ownerPart,
    filter.includeQuarantined ? undefined : { sql: "a.quarantined = 0", params: [] as unknown[] },
  ].filter(isPresent);
  return { clause: parts.map((p) => p.sql).join(" AND "), params: parts.flatMap((p) => p.params) };
}
export function listAssetRecords(db: HostDatabase, filter: AssetQueryFilter): AssetRecord[] {
  const { clause, params } = buildListWhere(filter);
  const sql = `${VIEW_SELECT} WHERE ${clause} ORDER BY a.created_at ASC, a.id ASC LIMIT ?`;
  return db.all<Record<string, unknown>>(sql, [...params, filter.limit ?? DEFAULT_MAX_ROWS]).map(toAssetRecord);
}
export const statsSummary = (db: HostDatabase): { files: number; assets: number; usages: number; bytes: number } => {
  const r = db.get<Record<string, unknown>>("SELECT (SELECT COUNT(*) FROM filestore_file) AS files, (SELECT COUNT(*) FROM filestore_asset) AS assets, (SELECT COUNT(*) FROM filestore_usage) AS usages, (SELECT COALESCE(SUM(size), 0) FROM filestore_file) AS bytes");
  return { files: num(r, "files"), assets: num(r, "assets"), usages: num(r, "usages"), bytes: num(r, "bytes") };
};
export function kindAggregates(db: HostDatabase, onlyKind?: string, onlyOwner?: string): Record<string, KindStats> {
  const base = "SELECT a.kind AS kind, COUNT(*) AS count, COALESCE(SUM(f.size), 0) AS bytes FROM filestore_asset a JOIN filestore_file f ON f.sha256 = a.sha256";
  const parts = [eqPart("a.kind = ?", onlyKind), eqPart("a.owner = ?", onlyOwner)].filter(isPresent);
  const where = parts.length === 0 ? "" : ` WHERE ${parts.map((p) => p.sql).join(" AND ")}`;
  const rows = db.all<{ kind: string; count: number; bytes: number }>(`${base}${where} GROUP BY a.kind`, parts.flatMap((p) => p.params));
  const out: Record<string, KindStats> = Object.create(null);
  for (const r of rows) out[r.kind] = { count: Number(r.count), bytes: Number(r.bytes) };
  return out;
}
export function listUnreferencedCandidates(db: HostDatabase, filter: { kind?: string; owner?: string }): SweepCandidateRow[] {
  const parts = [
    { sql: "NOT EXISTS (SELECT 1 FROM filestore_usage u WHERE u.asset_id = a.id)", params: [] as unknown[] },
    eqPart("a.kind = ?", filter.kind), eqPart("a.owner = ?", filter.owner),
  ].filter(isPresent);
  const sql = `SELECT a.id AS id, a.kind AS kind, a.sha256 AS sha256, a.owner AS owner, a.created_at AS created_at, a.quarantined AS quarantined, f.size AS size${VIEW_FROM} WHERE ${parts.map((p) => p.sql).join(" AND ")} ORDER BY a.created_at ASC, a.id ASC`;
  const rows = db.all<Record<string, unknown>>(sql, parts.flatMap((p) => p.params));
  return rows.map((r) => ({
    id: r.id as FileRef, kind: r.kind as string, sha256: r.sha256 as string, owner: r.owner as string,
    size: Number(r.size), createdAt: Number(r.created_at), quarantined: Number(r.quarantined) === 1,
  }));
}
export function shaReferenceCounts(db: HostDatabase): Map<string, number> {
  const rows = db.all<{ sha256: string; count: number }>("SELECT sha256, COUNT(*) AS count FROM filestore_asset GROUP BY sha256");
  return new Map(rows.map((r) => [r.sha256, Number(r.count)]));
}
export const deleteAssetIfUnreferenced = (db: HostDatabase, id: string): boolean =>
  db.run("DELETE FROM filestore_asset WHERE id = ? AND NOT EXISTS (SELECT 1 FROM filestore_usage u WHERE u.asset_id = filestore_asset.id)", [id]).changes > 0;
export const deleteFileIfUnreferenced = (db: HostDatabase, sha256: string): boolean =>
  db.run("DELETE FROM filestore_file WHERE sha256 = ? AND NOT EXISTS (SELECT 1 FROM filestore_asset a WHERE a.sha256 = filestore_file.sha256)", [sha256]).changes > 0;
