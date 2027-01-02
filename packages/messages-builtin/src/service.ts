// SPDX-License-Identifier: MPL-2.0
/**
 * SQLite-backed `messages@1` archive service: deduplicated appends, scoped
 * queries, FTS5/LIKE search, privacy deletion and retention sweeps, one
 * serialized queue. 062: stamps resolved inbound FileRefs and releases
 * their usages on every deletion path.
 */
import type { FilesStoreService, HostApi, HostDatabase } from "@roost/sdk";
import { isFileRef } from "@roost/sdk";
import { fail, type ResolvedMessagesSettings } from "./config.js";
import { describeError } from "./log.js";
import { deleteRows, enforceIncremental, sweepArchive, chunked, placeholders, type PruneRow, type ReleasedAttachmentRef } from "./prune.js";
import { buildFtsQuery, buildLikeTerms, buildSnippet, escapeLike, extractSearchTerms, normalizeForFts } from "./query.js";
import { MESSAGES_FTS_TABLE } from "./schema.js";
import {
  MESSAGE_ATTACHMENT_MAX_COUNT, MESSAGE_LIST_DEFAULT_LIMIT, MESSAGE_LIST_MAX_LIMIT, MESSAGE_META_MAX_BYTES,
  type ArchivedMessage, type AttachmentResolvedEvent, type MessageAppendInput, type MessageAppendResult,
  type MessageAttachmentInput, type MessageAttachmentRecord, type MessageDirection, type MessageListOptions,
  type MessageScopeFilter, type MessageSearchHit, type MessageSearchOptions, type MessagesDeleteScopeResult,
  type MessagesService, type MessagesStats, type MessagesStatsOptions, type MessagesSweepOptions, type MessagesSweepResult,
} from "./types.js";
export interface MessagesServiceOptions {
  /** Force the LIKE search path (used to test the degraded mode). */
  ftsAvailable?: boolean;
  /** The `files.store@1` handle the inbound usages were retained through (062). */
  filesStore?: () => FilesStoreService | undefined;
  /** Called after a usage coordinate is stamped so the archive claims it (062). */
  onUsageStamped?: (usageKey: string) => void;
}
interface MessageRow {
  seq: number; id: string; external_id: string | null; platform: string; bot_id: string; scope_id: string;
  channel_type: string; sender_id: string; sender_role: string | null; direction: string; content: string;
  content_bytes: number; created_at: number; archived_at: number; reply_to: string | null; thread_id: string | null; meta: string | null;
}
interface AttachmentRow {
  message_id: string; file_ref: string | null; kind: string; filename: string | null; content_type: string | null;
  size: number | null; width: number | null; height: number | null; meta: string | null;
}
interface NormalizedAttachment {
  fileRef?: string; kind: string; filename?: string; contentType?: string; size?: number; width?: number; height?: number; metaText: string | null;
}
interface NormalizedInput {
  id?: string; externalId?: string; platform: string; botId: string; scopeId: string; channelType: string;
  senderId: string; senderRole?: string; direction: MessageDirection; content: string; createdAt?: number;
  archivedAt?: number; replyTo?: string; threadId?: string; metaText: string | null; attachments: readonly NormalizedAttachment[];
}
interface WhereClause { sql: string; params: unknown[]; }
interface WhereContext { filter: MessageScopeFilter; alias: string; clauses: string[]; params: unknown[]; }
interface SearchQuery { db: HostDatabase; query: string; where: WhereClause; limit: number; offset: number; }
interface SearchRow extends MessageRow { rank?: number | null; }
interface StatsRow { count?: number; bytes?: number; firstAt?: number | null; lastAt?: number | null; scopes?: number; }
const MESSAGE_COLUMNS =
  "m.seq, m.id, m.external_id, m.platform, m.bot_id, m.scope_id, m.channel_type, m.sender_id, m.sender_role, m.direction, m.content, m.content_bytes, m.created_at, m.archived_at, m.reply_to, m.thread_id, m.meta";
const ATTACHMENT_COLUMNS =
  "message_id, file_ref, kind, filename, content_type, size, width, height, meta";
const CHUNK = 400;
const utf8Encoder = new TextEncoder();
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const utf8Bytes = (text: string): number => utf8Encoder.encode(text).byteLength;
function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value) as T;
  }
  for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  return Object.freeze(value) as T;
}
function parseMeta(text: string | null): Record<string, unknown> | undefined {
  if (text === null || text.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? deepFreeze(parsed) : undefined;
  } catch { return undefined; }
}
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
function requireString(value: unknown, field: string): string {
  if (!isNonEmptyString(value)) fail(`${field} must be a non-empty string`);
  return value;
}
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isIntegerNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
function optionalString(value: unknown, field: string, max = 512): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") fail(`${field} must be a string`);
  if (value.length === 0) return undefined;
  if (value.length > max) fail(`${field} is too long`);
  return value;
}
function optionalTime(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!isFiniteNumber(value)) fail(`${field} must be a finite number`);
  return value;
}
/**
 * Caller-supplied `archivedAt` is audit metadata, never a clock source: it
 * must be a safe integer and negative or far-future values are clamped to the
 * trusted host clock so one entry can never move the retention cutoff.
 */const ARCHIVED_AT_MAX_FUTURE_MS = 5 * 60_000;
function clampArchivedAt(value: number | undefined, now: number): number {
  if (value === undefined) return now;
  if (!isIntegerNumber(value)) fail("archivedAt must be a safe integer of epoch milliseconds");
  if (value < 0 || value > now + ARCHIVED_AT_MAX_FUTURE_MS) return now;
  return value;
}
function serializeMeta(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (!isRecord(raw)) fail("meta must be a plain object");
  let text: string;
  try {
    text = JSON.stringify(raw);
  } catch {
    fail("meta must be JSON-serializable");
  }
  if (utf8Bytes(text) > MESSAGE_META_MAX_BYTES) fail(`meta must not exceed ${MESSAGE_META_MAX_BYTES} bytes`);
  return text;
}
function assignOptional<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) (target as Record<string, unknown>)[key as string] = value;
}
function assignNotNull<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | null): void {
  if (value !== null) (target as Record<string, unknown>)[key as string] = value;
}
function attachmentKind(raw: Record<string, unknown>): string {
  const kind = requireString(raw.kind, "attachment.kind");
  if (kind.length > 64) fail("attachment.kind is too long");
  return kind;
}
function attachmentFileRef(raw: Record<string, unknown>): string | undefined {
  const value = raw.fileRef;
  if (value === undefined) return undefined;
  if (!isFileRef(value)) fail("attachment.fileRef must be a files.store FileRef");
  return value;
}
function attachmentCount(raw: Record<string, unknown>, field: "size" | "width" | "height"): number | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (!isIntegerNumber(value) || value < 0) fail(`attachment.${field} must be a non-negative integer`);
  return value;
}
function normalizeAttachment(raw: unknown): NormalizedAttachment {
  if (!isRecord(raw)) fail("attachments entries must be objects");
  const attachment: NormalizedAttachment = { kind: attachmentKind(raw), metaText: serializeMeta(raw.meta) };
  assignOptional(attachment, "fileRef", attachmentFileRef(raw));
  assignOptional(attachment, "filename", optionalString(raw.filename, "attachment.filename", 256));
  assignOptional(attachment, "contentType", optionalString(raw.contentType, "attachment.contentType", 128));
  assignOptional(attachment, "size", attachmentCount(raw, "size"));
  assignOptional(attachment, "width", attachmentCount(raw, "width"));
  assignOptional(attachment, "height", attachmentCount(raw, "height"));
  return attachment;
}
function normalizeAttachments(raw: unknown): readonly NormalizedAttachment[] {
  if (raw === undefined) return Object.freeze([]);
  if (!Array.isArray(raw)) fail("attachments must be an array");
  if (raw.length > MESSAGE_ATTACHMENT_MAX_COUNT) fail(`attachments must not exceed ${MESSAGE_ATTACHMENT_MAX_COUNT} entries`);
  return Object.freeze(raw.map(normalizeAttachment));
}
const isDirection = (value: unknown): value is MessageDirection => value === "in" || value === "out";
function normalizeAppendInput(raw: unknown): NormalizedInput {
  if (!isRecord(raw)) fail("append input must be an object");
  if (!isDirection(raw.direction)) fail('direction must be "in" or "out"');
  if (typeof raw.content !== "string") fail("content must be a string");
  const input: NormalizedInput = {
    platform: requireString(raw.platform, "platform"),
    botId: requireString(raw.botId, "botId"),
    scopeId: requireString(raw.scopeId, "scopeId"),
    channelType: requireString(raw.channelType, "channelType"),
    senderId: requireString(raw.senderId, "senderId"),
    direction: raw.direction,
    content: raw.content,
    metaText: serializeMeta(raw.meta),
    attachments: normalizeAttachments(raw.attachments),
  };
  assignOptional(input, "id", optionalString(raw.id, "id", 256));
  assignOptional(input, "externalId", optionalString(raw.externalId, "externalId", 256));
  assignOptional(input, "senderRole", optionalString(raw.senderRole, "senderRole", 64));
  assignOptional(input, "replyTo", optionalString(raw.replyTo, "replyTo", 256));
  assignOptional(input, "threadId", optionalString(raw.threadId, "threadId", 256));
  assignOptional(input, "createdAt", optionalTime(raw.createdAt, "createdAt"));
  assignOptional(input, "archivedAt", optionalTime(raw.archivedAt, "archivedAt"));
  return input;
}
function mapAttachmentRow(row: AttachmentRow): MessageAttachmentRecord {
  const record: MessageAttachmentRecord = { kind: row.kind };
  assignNotNull(record, "fileRef", row.file_ref);
  assignNotNull(record, "filename", row.filename);
  assignNotNull(record, "contentType", row.content_type);
  assignNotNull(record, "size", row.size);
  assignNotNull(record, "width", row.width);
  assignNotNull(record, "height", row.height);
  assignOptional(record, "meta", parseMeta(row.meta));
  return Object.freeze(record);
}
function mapMessageRow(row: MessageRow, attachments: readonly AttachmentRow[]): ArchivedMessage {
  const entry: ArchivedMessage = {
    id: row.id, seq: row.seq, platform: row.platform, botId: row.bot_id, scopeId: row.scope_id,
    channelType: row.channel_type, senderId: row.sender_id, direction: row.direction as MessageDirection,
    content: row.content, createdAt: row.created_at, archivedAt: row.archived_at,
    attachments: Object.freeze(attachments.map(mapAttachmentRow)),
  };
  assignNotNull(entry, "externalId", row.external_id);
  assignNotNull(entry, "senderRole", row.sender_role);
  assignNotNull(entry, "replyTo", row.reply_to);
  assignNotNull(entry, "threadId", row.thread_id);
  assignOptional(entry, "meta", parseMeta(row.meta));
  return Object.freeze(entry);
}
function addAttachmentRows(out: Map<string, AttachmentRow[]>, rows: readonly AttachmentRow[]): void {
  for (const row of rows) {
    const list = out.get(row.message_id) ?? [];
    list.push(row);
    out.set(row.message_id, list);
  }
}
function loadAttachments(db: HostDatabase, messageIds: readonly string[]): Map<string, AttachmentRow[]> {
  const out = new Map<string, AttachmentRow[]>();
  for (const part of chunked(messageIds, CHUNK)) {
    const rows = db.all<AttachmentRow>(
      `SELECT ${ATTACHMENT_COLUMNS} FROM message_attachments WHERE message_id IN (${placeholders(part.length)}) ORDER BY id ASC`,
      part,
    );
    addAttachmentRows(out, rows);
  }
  return out;
}
function mapRows(db: HostDatabase, rows: readonly MessageRow[]): readonly ArchivedMessage[] {
  const attachments = loadAttachments(db, rows.map((row) => row.id));
  return Object.freeze(rows.map((row) => mapMessageRow(row, attachments.get(row.id) ?? [])));
}
function normalizeLimit(value: unknown): number {
  if (value === undefined) return MESSAGE_LIST_DEFAULT_LIMIT;
  if (!isIntegerNumber(value)) fail("limit must be a positive integer");
  if (value < 1) fail("limit must be a positive integer");
  return Math.min(value, MESSAGE_LIST_MAX_LIMIT);
}
function normalizeOffset(value: unknown): number {
  if (value === undefined) return 0;
  if (!isIntegerNumber(value) || value < 0) fail("offset must be a non-negative integer");
  return value;
}
function normalizeBefore(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!isIntegerNumber(value) || value < 1) fail("before must be a positive integer cursor");
  return value;
}
type TextFilterKey = "platform" | "botId" | "senderId";
function addScopeClause(ctx: WhereContext): void {
  const { filter } = ctx;
  if (filter.scopeId !== undefined) {
    ctx.clauses.push(`${ctx.alias}.scope_id = ?`);
    ctx.params.push(requireString(filter.scopeId, "scopeId"));
    return;
  }
  if (filter.allScopes !== true) fail("scopeId is required (pass allScopes: true for cross-scope queries)");
}
function addTextFilter(ctx: WhereContext, spec: { key: TextFilterKey; column: string }): void {
  const value = ctx.filter[spec.key];
  if (value === undefined) return;
  ctx.clauses.push(`${ctx.alias}.${spec.column} = ?`);
  ctx.params.push(requireString(value, spec.key));
}
function addDirectionFilter(ctx: WhereContext): void {
  const { direction } = ctx.filter;
  if (direction === undefined) return;
  if (!isDirection(direction)) fail('direction must be "in" or "out"');
  ctx.clauses.push(`${ctx.alias}.direction = ?`);
  ctx.params.push(direction);
}
function addTimeBound(ctx: WhereContext, spec: { value: unknown; field: string; op: string }): void {
  if (spec.value === undefined) return;
  const time = optionalTime(spec.value, spec.field);
  if (time === undefined) return;
  ctx.clauses.push(`${ctx.alias}.created_at ${spec.op} ?`);
  ctx.params.push(time);
}
function buildScopeWhere(filter: MessageScopeFilter, alias: string): WhereClause {
  if (!isRecord(filter)) fail("query options must be an object");
  const ctx: WhereContext = { filter, alias, clauses: [], params: [] };
  addScopeClause(ctx);
  addTextFilter(ctx, { key: "platform", column: "platform" });
  addTextFilter(ctx, { key: "botId", column: "bot_id" });
  addTextFilter(ctx, { key: "senderId", column: "sender_id" });
  addDirectionFilter(ctx);
  addTimeBound(ctx, { value: filter.from, field: "from", op: ">=" });
  addTimeBound(ctx, { value: filter.to, field: "to", op: "<=" });
  return { sql: ctx.clauses.length === 0 ? "1 = 1" : ctx.clauses.join(" AND "), params: ctx.params };
}
function resolveStatsScope(options: MessagesStatsOptions): { scopeId: string | null; whereSql: string; params: unknown[] } {
  if (!isRecord(options)) fail("stats options must be an object");
  if (options.scopeId === undefined) return { scopeId: null, whereSql: "", params: [] };
  const scopeId = requireString(options.scopeId, "scopeId");
  return { scopeId, whereSql: " WHERE scope_id = ?", params: [scopeId] };
}
function statTime(value: unknown, count: number): number | null {
  if (count <= 0) return null;
  return typeof value === "number" ? value : null;
}
function mapStats(row: StatsRow | undefined, scopeId: string | null, ftsAvailable: boolean): MessagesStats {
  const count = Number(row?.count ?? 0);
  const scopes = count === 0 ? 0 : Number(row?.scopes ?? 0);
  return Object.freeze({ scopeId, count, bytes: Number(row?.bytes ?? 0), scopes, firstAt: statTime(row?.firstAt, count), lastAt: statTime(row?.lastAt, count), searchMode: ftsAvailable ? "fts5" : "like" });
}
function normalizeDryRun(options: unknown): boolean {
  if (!isRecord(options)) fail("sweep options must be an object");
  if (options.dryRun === undefined) return false;
  if (typeof options.dryRun !== "boolean") fail("dryRun must be a boolean");
  return options.dryRun;
}
function findExistingEntry(db: HostDatabase, input: NormalizedInput): ArchivedMessage | undefined {
  if (input.externalId === undefined) return undefined;
  const existing = db.get<MessageRow>(
    `SELECT ${MESSAGE_COLUMNS} FROM messages m
     WHERE m.platform = ? AND m.bot_id = ? AND m.scope_id = ? AND m.external_id = ? AND m.direction = ?`,
    [input.platform, input.botId, input.scopeId, input.externalId, input.direction],
  );
  if (existing === undefined) return undefined;
  const attachments = loadAttachments(db, [existing.id]).get(existing.id) ?? [];
  return mapMessageRow(existing, attachments);
}
function insertMessageRow(options: { db: HostDatabase; input: NormalizedInput; id: string; createdAt: number; archivedAt: number }): number {
  const { db, input } = options;
  const inserted = db.run(
    `INSERT INTO messages(id, external_id, platform, bot_id, scope_id, channel_type, sender_id, sender_role,
       direction, content, content_bytes, created_at, archived_at, reply_to, thread_id, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      options.id, input.externalId ?? null, input.platform, input.botId, input.scopeId,
      input.channelType, input.senderId, input.senderRole ?? null, input.direction,
      input.content, utf8Bytes(input.content), options.createdAt, options.archivedAt,
      input.replyTo ?? null, input.threadId ?? null, input.metaText,
    ],
  );
  return Number(inserted.lastInsertRowid);
}
function insertAttachmentRows(db: HostDatabase, messageId: string, attachments: readonly NormalizedAttachment[]): void {
  for (const attachment of attachments) {
    db.run(
      `INSERT INTO message_attachments(message_id, file_ref, kind, filename, content_type, size, width, height, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [messageId, attachment.fileRef ?? null, attachment.kind, attachment.filename ?? null, attachment.contentType ?? null,
        attachment.size ?? null, attachment.width ?? null, attachment.height ?? null, attachment.metaText],
    );
  }
}
function indexFtsRow(db: HostDatabase, seq: number, content: string, senderId: string): void {
  db.run(
    `INSERT INTO ${MESSAGES_FTS_TABLE}(rowid, search_text, raw_content, sender_id) VALUES (?, ?, ?, ?)`,
    [seq, normalizeForFts(content), content, senderId],
  );
}
function runFtsSearch(input: SearchQuery): SearchRow[] {
  const ftsQuery = buildFtsQuery(input.query);
  if (ftsQuery === null) return [];
  return input.db.all<SearchRow>(
    `SELECT ${MESSAGE_COLUMNS}, bm25(${MESSAGES_FTS_TABLE}) AS rank
     FROM ${MESSAGES_FTS_TABLE} JOIN messages m ON m.seq = ${MESSAGES_FTS_TABLE}.rowid
     WHERE ${MESSAGES_FTS_TABLE} MATCH ? AND ${input.where.sql}
     ORDER BY rank ASC, m.seq DESC LIMIT ? OFFSET ?`,
    [ftsQuery, ...input.where.params, input.limit, input.offset],
  );
}
function runLikeSearch(input: SearchQuery): SearchRow[] {
  const likeTerms = buildLikeTerms(input.query);
  if (likeTerms.length === 0) return [];
  const likeClauses = likeTerms.map(() => "(m.content LIKE ? ESCAPE '\\')").join(" AND ");
  const likeParams = likeTerms.map((term) => `%${escapeLike(term)}%`);
  return input.db.all<SearchRow>(
    `SELECT ${MESSAGE_COLUMNS}, NULL AS rank FROM messages m
     WHERE ${likeClauses} AND ${input.where.sql}
     ORDER BY m.seq DESC LIMIT ? OFFSET ?`,
    [...likeParams, ...input.where.params, input.limit, input.offset],
  );
}
function mapSearchHits(db: HostDatabase, rows: readonly SearchRow[], snippetTerms: readonly string[], secrets: readonly string[]): readonly MessageSearchHit[] {
  const attachments = loadAttachments(db, rows.map((row) => row.id));
  const hits = rows.map((row) => {
    const message = mapMessageRow(row, attachments.get(row.id) ?? []);
    const rank = typeof row.rank === "number" && Number.isFinite(row.rank) ? row.rank : null;
    const snippet = buildSnippet(row.content, snippetTerms, secrets);
    return Object.freeze({ message, snippet, rank });
  });
  return Object.freeze(hits);
}
const USAGE_REF_KIND_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const USAGE_REF_ID_RE = /^(?:[^\u0000-\u001f\u007f-\u009f]){1,256}$/;
interface StampInput { platform: string; botId: string; messageId: string; attachmentIndex: number; ref: string; usage?: { refKind: string; refId: string } }
interface StampRow { id: number; file_ref: string | null; meta: string | null }
const isBoundedString = (value: unknown, max: number): value is string => isNonEmptyString(value) && value.length <= max;
const isStringMatch = (value: unknown, re: RegExp): value is string => isNonEmptyString(value) && re.test(value);
function boundedIdentityOf(raw: Record<string, unknown>): { platform: string; botId: string; messageId: string } | undefined {
  if (!isBoundedString(raw.platform, 64)) return undefined;
  if (!isBoundedString(raw.botId, 64)) return undefined;
  if (!isBoundedString(raw.messageId, 256)) return undefined;
  return { platform: raw.platform, botId: raw.botId, messageId: raw.messageId };
}
function isBoundedAttachmentIndex(value: unknown): value is number {
  if (!isIntegerNumber(value)) return false;
  if (value < 0) return false;
  return value < MESSAGE_ATTACHMENT_MAX_COUNT;
}
function normalizeUsageCoordinates(value: unknown): { refKind: string; refId: string } | undefined {
  if (!isRecord(value)) return undefined;
  if (!isStringMatch(value.refKind, USAGE_REF_KIND_RE)) return undefined;
  if (!isStringMatch(value.refId, USAGE_REF_ID_RE)) return undefined;
  return { refKind: value.refKind, refId: value.refId };
}
/** Fail-closed validation of an `attachment.resolved` payload (062); invalid = ignored. */
function normalizeResolvedEvent(raw: unknown): StampInput | undefined {
  if (!isRecord(raw)) return undefined;
  const identity = boundedIdentityOf(raw);
  if (identity === undefined) return undefined;
  if (!isBoundedAttachmentIndex(raw.attachmentIndex)) return undefined;
  if (!isFileRef(raw.ref)) return undefined;
  const base = { ...identity, attachmentIndex: raw.attachmentIndex, ref: raw.ref };
  if (raw.usage === undefined) return base;
  const usage = normalizeUsageCoordinates(raw.usage);
  if (usage === undefined) return undefined;
  return { ...base, usage };
}
/** Merge usage coordinates into the existing attachment meta JSON (bounded). */
function mergeUsageMeta(existing: string | null, input: StampInput): string | undefined {
  let meta: Record<string, unknown> = {};
  if (existing !== null && existing.length > 0) {
    try {
      const parsed: unknown = JSON.parse(existing);
      if (!isRecord(parsed)) return undefined;
      meta = { ...parsed };
    } catch { return undefined; }
  }
  if (input.usage !== undefined) meta.usage = { refKind: input.usage.refKind, refId: input.usage.refId };
  const text = JSON.stringify(meta);
  return utf8Bytes(text) > MESSAGE_META_MAX_BYTES ? undefined : text;
}
export function createMessagesService(
  host: HostApi,
  db: HostDatabase,
  settings: ResolvedMessagesSettings,
  options: MessagesServiceOptions = {},
): MessagesService {
  const ftsAvailable = options.ftsAvailable !== false;
  let accepting = true;
  let closed = false;
  let tail: Promise<void> = Promise.resolve();
  let disposePromise: Promise<void> | undefined;
  const ensureAccepting = (): void => { if (!accepting) throw new Error("messages-builtin: service is closed"); };
  const ensureOpen = (): void => { if (closed) throw new Error("messages-builtin: service is closed"); };
  // 062 #57-07: best-effort release of inbound-attachment usages for deleted
  // rows; failures never block the deletion and are left to sweep/retry.
  const releaseAttachmentRefs = (refs: readonly ReleasedAttachmentRef[]): void => {
    const store = options.filesStore?.();
    if (store === undefined || refs.length === 0) return;
    for (const entry of refs) {
      if (!isFileRef(entry.ref)) continue;
      void store.release({ ref: entry.ref, refKind: entry.refKind, refId: entry.refId }).catch(() => undefined);
    }
  };
  const enqueue = <T>(task: () => T | Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  const wrap = (operation: string, error: unknown): never => {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("messages-builtin:")) throw error instanceof Error ? error : new Error(message);
    throw new Error(`messages-builtin: ${operation} failed: ${describeError(error, settings.secrets)}`);
  };
  const isBusy = (error: unknown): boolean => /busy|locked/i.test(error instanceof Error ? error.message : String(error));
  const withBusyRetry = async <T>(task: () => T | Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await task();
      } catch (error) {
        if (attempt >= 2 || !isBusy(error)) throw error;
        await host.sleep(10 * (attempt + 1));
      }
    }
  };
  const transaction = <T>(task: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = task();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* keep the original failure */ }
      throw error;
    }
  };
  const run = <T>(operation: string, task: () => T | Promise<T>): Promise<T> => {
    ensureAccepting();
    return enqueue(async () => {
      ensureOpen();
      try { return await task(); } catch (error) { return wrap(operation, error); }
    });
  };
  const loadEntryBySeq = (seq: number): ArchivedMessage => {
    const row = db.get<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.seq = ?`, [seq]);
    if (!row) fail("archive entry is missing after write");
    const attachments = loadAttachments(db, [row.id]).get(row.id) ?? [];
    return mapMessageRow(row, attachments);
  };
  const appendNow = (input: NormalizedInput): Promise<MessageAppendResult> =>
    withBusyRetry(() =>
      transaction(() => {
        const existing = findExistingEntry(db, input);
        if (existing) return Object.freeze({ entry: existing, deduped: true });
        const now = host.now();
        const archivedAt = clampArchivedAt(input.archivedAt, now);
        const createdAt = input.createdAt ?? archivedAt;
        const id = input.id ?? host.uuid();
        const seq = insertMessageRow({ db, input, id, createdAt, archivedAt });
        insertAttachmentRows(db, id, input.attachments);
        if (ftsAvailable) indexFtsRow(db, seq, input.content, input.senderId);
        const entry = loadEntryBySeq(seq);
        enforceIncremental({ db, settings, now, ftsAvailable, releaseRefs: releaseAttachmentRefs });
        return Object.freeze({ entry, deduped: false });
      }),
    );
  const listNow = (options: MessageListOptions): readonly ArchivedMessage[] => {
    const where = buildScopeWhere(options, "m");
    const before = normalizeBefore(options.before);
    const rows = db.all<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE ${where.sql}${before !== undefined ? " AND m.seq < ?" : ""} ORDER BY m.seq DESC LIMIT ?`,
      [...(before !== undefined ? [...where.params, before] : where.params), normalizeLimit(options.limit)],
    );
    return mapRows(db, rows);
  };
  const searchNow = (options: MessageSearchOptions): readonly MessageSearchHit[] => {
    if (!isRecord(options)) fail("search options must be an object");
    if (typeof options.query !== "string") fail("query must be a string");
    const where = buildScopeWhere(options, "m");
    const limit = normalizeLimit(options.limit);
    const offset = normalizeOffset(options.offset);
    const query: SearchQuery = { db, query: options.query, where, limit, offset };
    const rows = ftsAvailable ? runFtsSearch(query) : runLikeSearch(query);
    return mapSearchHits(db, rows, extractSearchTerms(options.query), settings.secrets);
  };
  const statsNow = (options: MessagesStatsOptions): MessagesStats => {
    const scope = resolveStatsScope(options);
  const row = db.get<StatsRow>(
    `SELECT COUNT(*) AS count, COALESCE(SUM(content_bytes), 0) AS bytes,
       MIN(created_at) AS firstAt, MAX(created_at) AS lastAt, COUNT(DISTINCT scope_id) AS scopes
     FROM messages${scope.whereSql}`,
    scope.params,
  );
    return mapStats(row, scope.scopeId, ftsAvailable);
  };
  const deleteScopeNow = (scopeId: string): Promise<MessagesDeleteScopeResult> =>
    withBusyRetry(() =>
      transaction(() => {
        const rows = db.all<PruneRow>("SELECT seq, id, content_bytes, created_at FROM messages WHERE scope_id = ? ORDER BY seq ASC", [scopeId]);
        const deleted = deleteRows(db, rows, ftsAvailable, releaseAttachmentRefs);
        return Object.freeze({ scopeId, deletedMessages: deleted.deletedMessages, deletedAttachments: deleted.deletedAttachments });
      }),
    );
  const deleteMessageNow = (id: string): Promise<boolean> =>
    withBusyRetry(() =>
      transaction(() => {
        const row = db.get<PruneRow>("SELECT seq, id, content_bytes, created_at FROM messages WHERE id = ?", [id]);
        if (!row) return false;
        return deleteRows(db, [row], ftsAvailable, releaseAttachmentRefs).deletedMessages > 0;
      }),
    );
  const sweepNow = (dryRun: boolean): Promise<MessagesSweepResult> =>
    withBusyRetry(() => {
      const now = host.now();
      if (dryRun) return sweepArchive({ db, settings, now, ftsAvailable, dryRun: true });
      return transaction(() => sweepArchive({ db, settings, now, ftsAvailable, dryRun: false, releaseRefs: releaseAttachmentRefs }));
    });
  const stampAttachmentRefNow = (input: StampInput): Promise<boolean> =>
    withBusyRetry(() =>
      transaction(() => {
        const row = db.get<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.platform = ? AND m.bot_id = ? AND m.external_id = ? AND m.direction = 'in'`,
          [input.platform, input.botId, input.messageId],
        );
        if (row === undefined) return false;
        const rows = db.all<StampRow>("SELECT id, file_ref, meta FROM message_attachments WHERE message_id = ? ORDER BY id ASC", [row.id]);
        const target = rows[input.attachmentIndex];
        if (target === undefined) return false;
        if (target.file_ref !== null) return target.file_ref === input.ref;
        const meta = mergeUsageMeta(target.meta, input);
        if (meta === undefined) return false;
        db.run("UPDATE message_attachments SET file_ref = ?, meta = ? WHERE id = ?", [input.ref, meta, target.id]);
        return true;
      }),
    );
  const waitBounded = async (promise: Promise<void>, timeoutMs: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([promise, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  return {
    async append(input) { return run("append", () => appendNow(normalizeAppendInput(input))); },
    async list(options = {}) { return run("list", () => listNow(options)); },
    async search(options) { return run("search", () => searchNow(options)); },
    async stats(options = {}) { return run("stats", () => statsNow(options)); },
    async deleteScope(scopeId) { return run("deleteScope", () => deleteScopeNow(requireString(scopeId, "scopeId"))); },
    async deleteMessage(id) { return run("deleteMessage", () => deleteMessageNow(requireString(id, "id"))); },
    async sweep(options = {}) { return run("sweep", () => sweepNow(normalizeDryRun(options))); },
    async attachResolvedAttachment(event: AttachmentResolvedEvent): Promise<boolean> {
      const input = normalizeResolvedEvent(event);
      if (input === undefined) return false;
      const stamped = await run("attach", () => stampAttachmentRefNow(input));
      if (stamped && input.usage !== undefined) options.onUsageStamped?.(input.usage.refId);
      return stamped;
    },
    async dispose() {
      if (disposePromise) return disposePromise;
      accepting = false;
      disposePromise = (async () => {
        await waitBounded(tail, settings.flushTimeoutMs);
        if (closed) return;
        closed = true;
        try {
          db.close();
        } catch (error) {
          wrap("close", error);
        }
      })();
      return disposePromise;
    },
  };
}
