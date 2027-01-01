// SPDX-License-Identifier: MPL-2.0
/**
 * Public contracts and defaults for `@roost/sticker-gallery`
 * (`stickers.gallery@1`). The module is optional, off by default at the
 * runtime level, and consumes `attachments.resolve@1` + `files.store@1`.
 */
import type { FileRef } from "@roost/sdk";

/** Kernel service name provided by this module. */
export const STICKER_GALLERY_SERVICE = "stickers.gallery@1";
/** Kernel module name. */
export const STICKER_GALLERY_MODULE_NAME = "sticker-gallery";
/** Index schema version stored in the module metadata table. */
export const STICKER_GALLERY_SCHEMA_VERSION = 1;

/** Image formats accepted end to end (044 resolver + 046 filestore). */
export const STICKER_FORMATS = ["png", "jpeg", "gif", "webp"] as const;
export type StickerFormat = (typeof STICKER_FORMATS)[number];

/** Canonical MIME type for each accepted format. */
export const STICKER_MIME_TYPES: Readonly<Record<StickerFormat, string>> = Object.freeze({
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
});

/** Reverse MIME lookup (safe against prototype keys). */
export const STICKER_FORMAT_BY_MIME: ReadonlyMap<string, StickerFormat> = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpeg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
] as const);

export type StickerGalleryMode = "auto" | "off";
export type StickerCollectWho = "all" | "owner";

/** Size / format thresholds applied after the attachment bytes are decoded. */
export interface StickerThresholds {
  allowedFormats: readonly StickerFormat[];
  minBytes: number;
  maxBytes: number;
  maxEdge: number;
  minRatio: number;
  maxRatio: number;
}
/** Gallery quotas and collection rate limits. */
export interface StickerLimits {
  maxPerHour: number;
  maxEntries: number;
  maxTotalBytes: number;
}
/** Which inbound messages may contribute stickers. */
export interface StickerSourcePolicy {
  groups: boolean;
  private: boolean;
  collectWho: StickerCollectWho;
  owners: readonly string[];
}
/** Privacy minimisation switches for stored metadata. */
export interface StickerPrivacyConfig {
  hashSenderId: boolean;
  includeMessageId: boolean;
  includeFilename: boolean;
}
/** Module configuration accepted by `stickerGalleryModule`. */
export interface StickerGalleryConfig {
  mode?: StickerGalleryMode;
  dbFile?: string;
  thresholds?: Partial<Omit<StickerThresholds, "allowedFormats">> & { allowedFormats?: readonly string[] };
  limits?: Partial<StickerLimits>;
  sources?: Partial<StickerSourcePolicy>;
  privacy?: Partial<StickerPrivacyConfig>;
  resolveTimeoutMs?: number;
  logger?: (line: string) => void;
}
/** Resolved, validated module configuration (internal to the module). */
export interface ResolvedStickerGalleryConfig {
  mode: StickerGalleryMode;
  dbFile: string;
  thresholds: StickerThresholds;
  limits: StickerLimits;
  sources: StickerSourcePolicy;
  privacy: StickerPrivacyConfig;
  resolveTimeoutMs: number;
  logger: (line: string) => void;
}
/** Source summary stored with a gallery entry (privacy-minimised by default). */
export interface StickerSource {
  platform: string;
  botId: string;
  scopeId: string;
  senderId?: string;
  messageId?: string;
}
/** One collected sticker entry. Reserved fields are never populated in 0.1. */
export interface StickerEntry {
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
  tags?: string[];
  category?: string;
  annotations?: Record<string, unknown>;
}
export interface StickerSourceFilter {
  platform?: string;
  botId?: string;
  scopeId?: string;
  senderId?: string;
}
export interface StickerListOptions {
  limit?: number;
  offset?: number;
  since?: number;
  source?: StickerSourceFilter;
  /** Reserved category filter for later semantic classification. */
  category?: string;
  /** Reserved tag filter for later semantic classification. */
  tag?: string;
}
export interface StickerListResult {
  entries: StickerEntry[];
  total: number;
  limit: number;
  offset: number;
}
export interface StickerGetOptions {
  withBytes?: boolean;
  maxBytes?: number;
}
export interface StickerGetResult {
  entry: StickerEntry;
  bytes?: Uint8Array;
  contentType: string;
}
export interface StickerRemoveResult {
  removed: boolean;
}
export interface StickerClearOptions {
  all?: boolean;
  source?: StickerSourceFilter;
  scopeId?: string;
}
export interface StickerClearResult {
  removed: number;
}
export interface StickerGalleryStats {
  entries: number;
  bytes: number;
  maxEntries: number;
  maxTotalBytes: number;
  maxPerHour: number;
  hourlyCount: number;
  sessionCollected: number;
  sessionSkipped: number;
}
/** Reserved selection query for task 048 (model-driven sticker picking). */
export interface StickerPickQuery {
  category?: string;
  tags?: readonly string[];
  limit?: number;
  source?: StickerSourceFilter;
}
/** `stickers.gallery@1`: read/remove/stats over the local sticker gallery. */
export interface StickerGalleryService {
  list(options?: StickerListOptions): Promise<StickerListResult>;
  get(ref: FileRef, options?: StickerGetOptions): Promise<StickerGetResult>;
  remove(ref: FileRef): Promise<StickerRemoveResult>;
  clear(options?: StickerClearOptions): Promise<StickerClearResult>;
  stats(): Promise<StickerGalleryStats>;
  /** Awaits all in-flight collection tasks (used by tests and orderly shutdown). */
  whenIdle(): Promise<void>;
  /** Reserved for task 048; intentionally not implemented in 0.1. */
  pick?(query: StickerPickQuery): Promise<StickerEntry[]>;
}
