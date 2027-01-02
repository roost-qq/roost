// SPDX-License-Identifier: MPL-2.0
/**
 * Public constants and types for `messages@1` (`@roost/messages-builtin`).
 * The contract lives in this package rather than `@roost/sdk` to keep the
 * SDK line budget intact; it can be promoted to the SDK later without
 * changing the wire shape.
 */
export const MESSAGES_SERVICE = "messages@1";
export const MESSAGES_MODULE_NAME = "messages-builtin";
export const MESSAGES_SCHEMA_VERSION = 1;
export const MESSAGE_RECEIVED_EVENT = "message.received";
export const MESSAGE_DELIVERED_EVENT = "message.delivered";
/** Emitted by attachment resolvers once a FileRef is persisted for an inbound attachment (062). */
export const ATTACHMENT_RESOLVED_EVENT = "attachment.resolved";
export interface AttachmentUsageCoordinates { readonly refKind: string; readonly refId: string }
/** Payload of `attachment.resolved`: identity + persisted ref coordinates only (no URL/bytes). */
export interface AttachmentResolvedEvent {
  readonly platform: string; readonly botId: string; readonly messageId: string;
  readonly attachmentIndex: number; readonly ref: string; readonly kind?: string;
  readonly usage?: AttachmentUsageCoordinates;
}
export const DEFAULT_MESSAGES_FILE = "roost.db";
export const DEFAULT_MESSAGES_RETENTION_DAYS = 90;
export const DEFAULT_MESSAGES_MAX_ENTRIES = 100_000;
export const DEFAULT_MESSAGES_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MESSAGES_FLUSH_TIMEOUT_MS = 1_000;
export const MESSAGE_LIST_DEFAULT_LIMIT = 50;
export const MESSAGE_LIST_MAX_LIMIT = 200;
export const MESSAGE_ATTACHMENT_MAX_COUNT = 32;
export const MESSAGE_META_MAX_BYTES = 4_096;
export const MESSAGE_SEARCH_QUERY_MAX_CHARS = 512;
export const MESSAGE_SEARCH_MAX_TERMS = 16;
export type MessageDirection = "in" | "out";
export type MessagesSearchMode = "fts5" | "like";
export interface MessageAttachmentRecord {
  /** Opaque `files.store@1` reference (`fil_<32 hex>`); never a path or URL. */
  readonly fileRef?: string;
  readonly kind: string; readonly filename?: string;
  readonly contentType?: string; readonly size?: number;
  readonly width?: number; readonly height?: number;
  readonly meta?: Record<string, unknown>;
}
export type MessageAttachmentInput = MessageAttachmentRecord;
export interface ArchivedMessage {
  readonly id: string; readonly seq: number;
  readonly externalId?: string;
  readonly platform: string; readonly botId: string;
  readonly scopeId: string; readonly channelType: string;
  readonly senderId: string; readonly senderRole?: string;
  readonly direction: MessageDirection;
  readonly content: string; readonly createdAt: number;
  readonly archivedAt: number;
  readonly replyTo?: string; readonly threadId?: string;
  readonly meta?: Record<string, unknown>;
  readonly attachments: readonly MessageAttachmentRecord[];
}
export interface MessageAppendInput {
  id?: string; externalId?: string;
  platform: string; botId: string;
  scopeId: string; channelType: string;
  senderId: string; senderRole?: string;
  direction: MessageDirection;
  content: string;
  createdAt?: number; archivedAt?: number;
  replyTo?: string; threadId?: string;
  meta?: Record<string, unknown>;
  attachments?: readonly MessageAttachmentInput[];
}
export interface MessageAppendResult {
  readonly entry: ArchivedMessage;
  readonly deduped: boolean;
}
export interface MessageScopeFilter {
  /** Scope to query. Required unless `allScopes: true` is passed explicitly. */
  scopeId?: string;
  /** Explicit cross-scope authorization for administrative queries. */
  allScopes?: boolean;
  platform?: string; botId?: string;
  senderId?: string;
  direction?: MessageDirection;
  /** Inclusive lower bound on `createdAt` (epoch ms). */
  from?: number;
  /** Inclusive upper bound on `createdAt` (epoch ms). */
  to?: number;
}
export interface MessageListOptions extends MessageScopeFilter {
  /** Default 50, clamped to at most 200. */
  limit?: number;
  /** Stable pagination cursor: only messages with `seq < before`. */
  before?: number;
}
export interface MessageSearchOptions extends MessageScopeFilter {
  query: string;
  limit?: number;
  offset?: number;
}
export interface MessageSearchHit {
  readonly message: ArchivedMessage;
  readonly snippet: string;
  readonly rank: number | null;
}
export interface MessagesStatsOptions {
  scopeId?: string;
}
export interface MessagesStats {
  readonly scopeId: string | null;
  readonly count: number;
  /** Estimated UTF-8 bytes of archived message text (attachments excluded). */
  readonly bytes: number;
  readonly scopes: number;
  readonly firstAt: number | null;
  readonly lastAt: number | null;
  readonly searchMode: MessagesSearchMode;
}
export interface MessagesSweepOptions {
  dryRun?: boolean;
}
export interface MessagesSweepResult {
  readonly dryRun: boolean;
  readonly removedMessages: number;
  readonly removedAttachments: number;
  readonly freedBytes: number;
  readonly expiredByAge: number;
  readonly trimmedByEntries: number;
  readonly trimmedByBytes: number;
}
export interface MessagesDeleteScopeResult {
  readonly scopeId: string;
  readonly deletedMessages: number;
  readonly deletedAttachments: number;
}
export interface MessagesBuiltinConfig {
  /** Database path relative to the host `dataDir`; default `"roost.db"`. */
  file?: string;
  busyTimeoutMs?: number;
  /** Max age in days; `0` disables age expiry. Default 90. */
  retentionDays?: number;
  /** Max archived rows; `0` disables the entry quota. Default 100000. */
  maxEntries?: number;
  /** Max estimated content bytes; `0` disables the byte quota. Default 64 MiB. */
  maxBytes?: number;
  /** Bounded wait for pending writes during dispose; default 1000 ms. */
  flushTimeoutMs?: number;
  logger?: (line: string) => void;
  /** Values redacted from log/error lines (never message content). */
  secrets?: readonly string[];
}
/** Outbound kernel event emitted by the send path after a successful delivery. */
export interface OutboundMessageEvent {
  platform: string;
  botId: string;
  scopeId: string;
  channelType?: string;
  senderId: string;
  senderRole?: string;
  externalId?: string;
  content: string;
  timestamp?: number;
  replyTo?: string;
  attachments?: readonly MessageAttachmentInput[];
}
/** Public `messages@1` service contract. */
export interface MessagesService {
  append(input: MessageAppendInput): Promise<MessageAppendResult>;
  list(options?: MessageListOptions): Promise<readonly ArchivedMessage[]>;
  search(options: MessageSearchOptions): Promise<readonly MessageSearchHit[]>;
  stats(options?: MessagesStatsOptions): Promise<MessagesStats>;
  deleteScope(scopeId: string): Promise<MessagesDeleteScopeResult>;
  deleteMessage(id: string): Promise<boolean>;
  sweep(options?: MessagesSweepOptions): Promise<MessagesSweepResult>;
  /** Stamp a resolved FileRef onto the archived attachment (062); false = nothing stamped. */
  attachResolvedAttachment(event: AttachmentResolvedEvent): Promise<boolean>;
  dispose(): Promise<void>;
}
