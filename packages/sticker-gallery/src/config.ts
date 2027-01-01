// SPDX-License-Identifier: MPL-2.0
/**
 * Configuration defaults and fail-closed validation for the sticker gallery.
 * Defaults follow the dsh-roost / aurabot consensus (5 KB–1 MB, max edge 1024,
 * aspect ratio 0.75–1.8) and are overridable in the module config object.
 */
import {
  STICKER_FORMATS,
  type ResolvedStickerGalleryConfig,
  type StickerCollectWho,
  type StickerFormat,
  type StickerGalleryConfig,
  type StickerLimits,
  type StickerPrivacyConfig,
  type StickerSourcePolicy,
  type StickerThresholds,
} from "./types.js";

export const DEFAULT_STICKER_THRESHOLDS: Readonly<StickerThresholds> = Object.freeze({
  allowedFormats: Object.freeze([...STICKER_FORMATS]) as readonly StickerFormat[],
  minBytes: 5 * 1024,
  maxBytes: 1024 * 1024,
  maxEdge: 1024,
  minRatio: 0.75,
  maxRatio: 1.8,
});

export const DEFAULT_STICKER_LIMITS: Readonly<StickerLimits> = Object.freeze({
  maxPerHour: 30,
  maxEntries: 500,
  maxTotalBytes: 50 * 1024 * 1024,
});

export const DEFAULT_STICKER_SOURCES: Readonly<StickerSourcePolicy> = Object.freeze({
  groups: true,
  private: true,
  collectWho: "all",
  owners: Object.freeze([]) as readonly string[],
});

export const DEFAULT_STICKER_PRIVACY: Readonly<StickerPrivacyConfig> = Object.freeze({
  hashSenderId: true,
  includeMessageId: true,
  includeFilename: true,
});

export const DEFAULT_STICKER_DB_FILE = "sticker-gallery/gallery.sqlite";
export const DEFAULT_STICKER_RESOLVE_TIMEOUT_MS = 15_000;
const MAX_CONFIG_MAX_BYTES = 16 * 1024 * 1024;

function fail(detail: string): never {
  throw new Error(`sticker-gallery: ${detail}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value === null) return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype) return true;
  return proto === null;
}

function recordField(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) fail(`${label} must be an object`);
  return value;
}

function boolField(value: unknown, fallback: boolean, label: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(`${label} must be a boolean`);
  return value;
}

function intField(value: unknown, fallback: number, label: string, min: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number") fail(`${label} must be an integer >= ${min}`);
  if (!Number.isSafeInteger(value)) fail(`${label} must be an integer >= ${min}`);
  if (value < min) fail(`${label} must be an integer >= ${min}`);
  return value;
}

function finiteField(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number") fail(`${label} must be a positive number`);
  if (!Number.isFinite(value)) fail(`${label} must be a positive number`);
  if (value <= 0) fail(`${label} must be a positive number`);
  return value;
}

function parseFormats(value: unknown): StickerFormat[] {
  if (value === undefined) return [...DEFAULT_STICKER_THRESHOLDS.allowedFormats];
  if (!Array.isArray(value)) fail("thresholds.allowedFormats must be a non-empty array");
  if (value.length === 0) fail("thresholds.allowedFormats must be a non-empty array");
  const out: StickerFormat[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") fail("thresholds.allowedFormats contains an unsupported format");
    if (!(STICKER_FORMATS as readonly string[]).includes(entry)) fail("thresholds.allowedFormats contains an unsupported format");
    if (!out.includes(entry as StickerFormat)) out.push(entry as StickerFormat);
  }
  return out;
}

function parseThresholds(raw: unknown): StickerThresholds {
  const input = recordField(raw, "thresholds");
  const allowedFormats = parseFormats(input.allowedFormats);
  const minBytes = intField(input.minBytes, DEFAULT_STICKER_THRESHOLDS.minBytes, "thresholds.minBytes", 0);
  const maxBytes = intField(input.maxBytes, DEFAULT_STICKER_THRESHOLDS.maxBytes, "thresholds.maxBytes", 1);
  if (maxBytes > MAX_CONFIG_MAX_BYTES) fail("thresholds.maxBytes exceeds the supported maximum");
  if (maxBytes < minBytes) fail("thresholds.maxBytes must be >= thresholds.minBytes");
  const maxEdge = intField(input.maxEdge, DEFAULT_STICKER_THRESHOLDS.maxEdge, "thresholds.maxEdge", 1);
  const minRatio = finiteField(input.minRatio, DEFAULT_STICKER_THRESHOLDS.minRatio, "thresholds.minRatio");
  const maxRatio = finiteField(input.maxRatio, DEFAULT_STICKER_THRESHOLDS.maxRatio, "thresholds.maxRatio");
  if (maxRatio < minRatio) fail("thresholds.maxRatio must be >= thresholds.minRatio");
  return { allowedFormats, minBytes, maxBytes, maxEdge, minRatio, maxRatio };
}

function parseLimits(raw: unknown): StickerLimits {
  const input = recordField(raw, "limits");
  return {
    maxPerHour: intField(input.maxPerHour, DEFAULT_STICKER_LIMITS.maxPerHour, "limits.maxPerHour", 1),
    maxEntries: intField(input.maxEntries, DEFAULT_STICKER_LIMITS.maxEntries, "limits.maxEntries", 1),
    maxTotalBytes: intField(input.maxTotalBytes, DEFAULT_STICKER_LIMITS.maxTotalBytes, "limits.maxTotalBytes", 1),
  };
}

function parseCollectWho(value: unknown): StickerCollectWho {
  if (value === undefined) return DEFAULT_STICKER_SOURCES.collectWho;
  if (value === "all") return value;
  if (value === "owner") return value;
  fail('sources.collectWho must be "all" or "owner"');
}

function parseOwners(value: unknown): string[] {
  if (value === undefined) return [...DEFAULT_STICKER_SOURCES.owners];
  if (!Array.isArray(value)) fail("sources.owners must be an array of strings");
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") fail("sources.owners entries must be non-empty strings");
    if (entry.length === 0) fail("sources.owners entries must be non-empty strings");
    out.push(entry);
  }
  return out;
}

function parseSources(raw: unknown): StickerSourcePolicy {
  const input = recordField(raw, "sources");
  return {
    groups: boolField(input.groups, DEFAULT_STICKER_SOURCES.groups, "sources.groups"),
    private: boolField(input.private, DEFAULT_STICKER_SOURCES.private, "sources.private"),
    collectWho: parseCollectWho(input.collectWho),
    owners: parseOwners(input.owners),
  };
}

function parsePrivacy(raw: unknown): StickerPrivacyConfig {
  const input = recordField(raw, "privacy");
  return {
    hashSenderId: boolField(input.hashSenderId, DEFAULT_STICKER_PRIVACY.hashSenderId, "privacy.hashSenderId"),
    includeMessageId: boolField(input.includeMessageId, DEFAULT_STICKER_PRIVACY.includeMessageId, "privacy.includeMessageId"),
    includeFilename: boolField(input.includeFilename, DEFAULT_STICKER_PRIVACY.includeFilename, "privacy.includeFilename"),
  };
}

function parseMode(value: unknown): "auto" | "off" {
  if (value === undefined) return "auto";
  if (value === "auto") return value;
  if (value === "off") return value;
  fail('mode must be "auto" or "off"');
}

function parseDbFile(value: unknown): string {
  if (value === undefined) return DEFAULT_STICKER_DB_FILE;
  if (typeof value !== "string") fail("dbFile must be a non-empty string");
  if (value.trim().length === 0) fail("dbFile must be a non-empty string");
  if (/[\u0000-\u001f\u007f]/.test(value)) fail("dbFile must not contain control characters");
  return value;
}

function parseLogger(value: unknown): (line: string) => void {
  if (value === undefined) return () => {};
  if (typeof value !== "function") fail("logger must be a function");
  return value as (line: string) => void;
}

function assertConfigObject(raw: unknown): void {
  if (raw === undefined) return;
  if (!isPlainObject(raw)) fail("config must be an object");
}

/** Validates raw module config and merges defaults; throws readable errors. */
export function resolveStickerGalleryConfig(raw: unknown): ResolvedStickerGalleryConfig {
  assertConfigObject(raw);
  const input = (raw ?? {}) as StickerGalleryConfig & Record<string, unknown>;
  return {
    mode: parseMode(input.mode),
    dbFile: parseDbFile(input.dbFile),
    thresholds: parseThresholds(input.thresholds),
    limits: parseLimits(input.limits),
    sources: parseSources(input.sources),
    privacy: parsePrivacy(input.privacy),
    resolveTimeoutMs: intField(input.resolveTimeoutMs, DEFAULT_STICKER_RESOLVE_TIMEOUT_MS, "resolveTimeoutMs", 1),
    logger: parseLogger(input.logger),
  };
}
