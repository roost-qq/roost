// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/messages-builtin — `messages@1` full message archive backed by Host
 * SQLite. Pure L1 module (no `node:*` imports): SQL goes through `host.sql`,
 * media stays in `files.store@1` as FileRef metadata only.
 */
import type { Context, ModuleDefinition } from "@roost/kernel";
import { CONTRACTS, type FilesStoreService, type HostApi, type HostDatabase } from "@roost/sdk";
import { inboundToAppendInput, outboundToAppendInput } from "./archive.js";
import { resolveMessagesSettings, type ResolvedMessagesSettings } from "./config.js";
import { createSafeLog, describeError, type SafeLog } from "./log.js";
import { detectFts5 } from "./query.js";
import { ensureMessagesSchema, setupMessagesFts } from "./schema.js";
import { createMessagesService } from "./service.js";
import {
  ATTACHMENT_RESOLVED_EVENT,
  MESSAGE_RECEIVED_EVENT,
  MESSAGE_DELIVERED_EVENT,
  MESSAGES_SERVICE,
  type AttachmentResolvedEvent,
  type MessageAppendInput,
  type MessagesBuiltinConfig,
  type MessagesService,
} from "./types.js";
export { DEFAULT_MESSAGES_FILE, DEFAULT_MESSAGES_MAX_BYTES, DEFAULT_MESSAGES_MAX_ENTRIES, DEFAULT_MESSAGES_RETENTION_DAYS, ATTACHMENT_RESOLVED_EVENT, MESSAGE_RECEIVED_EVENT, MESSAGE_DELIVERED_EVENT, MESSAGES_MODULE_NAME, MESSAGES_SCHEMA_VERSION, MESSAGES_SERVICE } from "./types.js";
export type {
  ArchivedMessage,
  AttachmentResolvedEvent,
  AttachmentUsageCoordinates,
  MessageAppendInput,
  MessageAppendResult,
  MessageAttachmentInput,
  MessageAttachmentRecord,
  MessageDirection,
  MessageListOptions,
  MessageScopeFilter,
  MessageSearchHit,
  MessageSearchOptions,
  MessagesBuiltinConfig,
  MessagesDeleteScopeResult,
  MessagesSearchMode,
  MessagesService,
  MessagesStats,
  MessagesStatsOptions,
  MessagesSweepOptions,
  MessagesSweepResult,
  OutboundMessageEvent,
} from "./types.js";
export { ensureMessagesSchema, setupMessagesFts, MESSAGES_FTS_TABLE, MESSAGES_MIGRATIONS, SCHEMA_MIGRATIONS_TABLE } from "./schema.js";
export { createMessagesService, type MessagesServiceOptions } from "./service.js";
export { resolveMessagesSettings, type ResolvedMessagesSettings } from "./config.js";
export { inboundToAppendInput, outboundToAppendInput, extractReadableText, normalizeAttachments } from "./archive.js";
export { buildFtsQuery, buildLikeTerms, buildSnippet, detectFts5, escapeLike, extractSearchTerms, normalizeForFts } from "./query.js";
export { createSafeLog, describeError, sanitizeLogText } from "./log.js";
const CORRUPTION_PATTERN = /not a database|corrupt|malformed/i;
interface OpenedArchive { db: HostDatabase; ftsAvailable: boolean }
interface ArchiveRegistration { removeService: () => void; offInbound: () => void; offOutbound: () => void; offResolved: () => void }
type EventArchiver = (direction: "in" | "out", mapper: (raw: unknown) => MessageAppendInput | undefined, raw: unknown) => void;
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function wrapOpenError(file: string, error: unknown): Error {
  const message = messageOf(error);
  if (message.startsWith("messages-builtin:")) return error instanceof Error ? error : new Error(message);
  if (CORRUPTION_PATTERN.test(message)) {
    return new Error(
      `messages-builtin: database "${file}" is corrupt or unreadable (${message}); the original file was preserved, restore from backup or remove it manually`,
    );
  }
  return new Error(`messages-builtin: failed to open database "${file}": ${message}`);
}
function closeQuietly(db: HostDatabase | undefined): void {
  if (db === undefined) return;
  try {
    db.close();
  } catch {
    /* best-effort close while reporting the open failure */
  }
}
function openArchiveDatabase(host: HostApi, settings: ResolvedMessagesSettings): OpenedArchive {
  let db: HostDatabase | undefined;
  try {
    db = host.sql.open(settings.file);
    if (settings.busyTimeoutMs !== undefined) db.exec(`PRAGMA busy_timeout = ${settings.busyTimeoutMs}`);
    ensureMessagesSchema(db);
    const ftsAvailable = detectFts5(db) ? setupMessagesFts(db) : false;
    return { db, ftsAvailable };
  } catch (error) {
    closeQuietly(db);
    throw wrapOpenError(settings.file, error);
  }
}
function appendArchived(input: { service: MessagesService; log: SafeLog; settings: ResolvedMessagesSettings; direction: "in" | "out"; entry: MessageAppendInput }): void {
  void input.service.append(input.entry).then(
    () => undefined,
    (error) => input.log("archive-failed", { direction: input.direction, error: describeError(error, input.settings.secrets) }),
  );
}
function createEventArchiver(service: MessagesService, log: SafeLog, settings: ResolvedMessagesSettings): EventArchiver {
  return (direction, mapper, raw) => {
    let input: MessageAppendInput | undefined;
    try {
      input = mapper(raw);
    } catch (error) {
      log("archive-ignored", { direction, reason: "malformed", error: describeError(error, settings.secrets) });
      return;
    }
    if (input === undefined) {
      log("archive-ignored", { direction, reason: "malformed" });
      return;
    }
    appendArchived({ service, log, settings, direction, entry: input });
  };
}
function rollbackRegistration(rollback: Array<() => void>, service: MessagesService): void {
  for (const dispose of rollback.reverse()) dispose();
  void service.dispose().catch(() => undefined);
}
/** 062: claim the usage on the resolver ledger once the archive owns the ref. */
function claimStampedUsage(ctx: Context, key: string): void {
  const resolver = ctx.get<{ claimUsage?: (usageKey: string) => boolean }>(CONTRACTS.attachmentResolve);
  if (typeof resolver?.claimUsage === "function") resolver.claimUsage(key);
}
/** 062: stamp resolved inbound FileRefs onto archive rows; failures degrade to unclaimed usages. */
function handleResolvedEvent(service: MessagesService, log: SafeLog, settings: ResolvedMessagesSettings): (raw: unknown) => void {
  return (raw: unknown) => {
    void service.attachResolvedAttachment(raw as AttachmentResolvedEvent).then(
      () => undefined,
      (error) => log("attachment-ref-error", { error: describeError(error, settings.secrets) }),
    );
  };
}
function registerArchive(ctx: Context, service: MessagesService, archiver: EventArchiver, onResolved: (raw: unknown) => void): ArchiveRegistration {
  const rollback: Array<() => void> = [];
  try {
    rollback.push(ctx.provide(MESSAGES_SERVICE, service));
    rollback.push(ctx.on(MESSAGE_RECEIVED_EVENT, (raw) => archiver("in", inboundToAppendInput, raw)));
    rollback.push(ctx.on(MESSAGE_DELIVERED_EVENT, (raw) => archiver("out", outboundToAppendInput, raw)));
    rollback.push(ctx.on(ATTACHMENT_RESOLVED_EVENT, onResolved));
  } catch (error) {
    rollbackRegistration(rollback, service);
    throw error;
  }
  const [removeService, offInbound, offOutbound, offResolved] = rollback as [() => void, () => void, () => void, () => void];
  return { removeService, offInbound, offOutbound, offResolved };
}
export const messagesBuiltinModule: ModuleDefinition<MessagesBuiltinConfig> = {
  name: "messages-builtin",
  inject: [CONTRACTS.host],
  apply(rawCtx, config = {}) {
    const ctx = rawCtx as Context;
    const host = ctx.get<HostApi>(CONTRACTS.host);
    if (!host) throw new Error(`messages-builtin: missing ${CONTRACTS.host} service`);
    if (ctx.has(MESSAGES_SERVICE)) throw new Error("messages-builtin: messages@1 service is already registered");
    const settings = resolveMessagesSettings(config);
    const { db, ftsAvailable } = openArchiveDatabase(host, settings);
    const service = createMessagesService(host, db, settings, { ftsAvailable, filesStore: () => ctx.get<FilesStoreService>(CONTRACTS.filesStore), onUsageStamped: (key) => claimStampedUsage(ctx, key) });
    const log = createSafeLog(settings.logger, settings.secrets);
    const registration = registerArchive(ctx, service, createEventArchiver(service, log, settings), handleResolvedEvent(service, log, settings));
    let disposed = false;
    return async () => {
      if (disposed) return;
      disposed = true;
      registration.offInbound();
      registration.offOutbound();
      registration.offResolved();
      try {
        await service.dispose();
      } finally {
        registration.removeService();
      }
    };
  },
};
