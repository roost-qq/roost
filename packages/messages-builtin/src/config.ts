// SPDX-License-Identifier: MPL-2.0
/**
 * Configuration validation for messages-builtin. Invalid values fail with a
 * readable `messages-builtin:` error and never echo raw values.
 */
import {
  DEFAULT_MESSAGES_FILE,
  DEFAULT_MESSAGES_FLUSH_TIMEOUT_MS,
  DEFAULT_MESSAGES_MAX_BYTES,
  DEFAULT_MESSAGES_MAX_ENTRIES,
  DEFAULT_MESSAGES_RETENTION_DAYS,
  type MessagesBuiltinConfig,
} from "./types.js";
export const MAX_RETENTION_DAYS = 36_500;
export const MAX_ENTRIES_LIMIT = 10_000_000;
export const MAX_BUSY_TIMEOUT_MS = 60_000;
export const MAX_FLUSH_TIMEOUT_MS = 60_000;
const MAX_DB_FILE_LENGTH = 240;
export interface ResolvedMessagesSettings {
  readonly file: string;
  readonly busyTimeoutMs: number | undefined;
  readonly retentionDays: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly flushTimeoutMs: number;
  readonly logger: ((line: string) => void) | undefined;
  readonly secrets: readonly string[];
}
export function fail(detail: string): never {
  throw new Error(`messages-builtin: ${detail}`);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value === null) return false;
  if (Array.isArray(value)) return false;
  return true;
}
function hasControl(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 31) return true;
    if (code === 127) return true;
  }
  return false;
}
function isBadSegment(segment: string): boolean {
  if (segment.length === 0) return true;
  if (segment === ".") return true;
  return segment === "..";
}
function isUnsafeFilePath(path: string): boolean {
  if (path.length === 0) return true;
  if (path.length > MAX_DB_FILE_LENGTH) return true;
  if (hasControl(path)) return true;
  if (path.includes(":")) return true;
  if (path.startsWith("/")) return true;
  return path.split("/").some(isBadSegment);
}
function parseFile(value: unknown): string {
  if (value === undefined) return DEFAULT_MESSAGES_FILE;
  if (typeof value !== "string") fail("file must be a non-empty relative path");
  const normalized = value.replace(/\\/g, "/");
  if (isUnsafeFilePath(normalized)) fail("file must be a safe relative path");
  return normalized;
}
interface IntSpec {
  value: unknown;
  fallback: number;
  min: number;
  max: number;
  label: string;
}
function isIntegerValue(value: unknown): value is number {
  if (typeof value !== "number") return false;
  return Number.isSafeInteger(value);
}
function badInt(spec: IntSpec): never {
  fail(`${spec.label} must be an integer between ${spec.min} and ${spec.max}`);
}
function intSetting(spec: IntSpec): number {
  if (spec.value === undefined) return spec.fallback;
  if (!isIntegerValue(spec.value)) badInt(spec);
  if (spec.value < spec.min) badInt(spec);
  if (spec.value > spec.max) badInt(spec);
  return spec.value;
}
function parseLogger(value: unknown): ((line: string) => void) | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "function") fail("logger must be a function");
  return value as (line: string) => void;
}
function parseSecrets(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) fail("secrets must be an array of strings");
  if (value.some((item) => typeof item !== "string")) fail("secrets must be an array of strings");
  return Object.freeze((value as string[]).filter((item) => item.length > 0));
}
function optionalBusyTimeout(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  return intSetting({ value, fallback: 0, min: 0, max: MAX_BUSY_TIMEOUT_MS, label: "busyTimeoutMs" });
}
export function resolveMessagesSettings(config: MessagesBuiltinConfig | Record<string, unknown> = {}): ResolvedMessagesSettings {
  if (!isRecord(config)) fail("config must be an object");
  const raw = config as Record<string, unknown>;
  const settings: ResolvedMessagesSettings = {
    file: parseFile(raw.file),
    busyTimeoutMs: optionalBusyTimeout(raw.busyTimeoutMs),
    retentionDays: intSetting({ value: raw.retentionDays, fallback: DEFAULT_MESSAGES_RETENTION_DAYS, min: 0, max: MAX_RETENTION_DAYS, label: "retentionDays" }),
    maxEntries: intSetting({ value: raw.maxEntries, fallback: DEFAULT_MESSAGES_MAX_ENTRIES, min: 0, max: MAX_ENTRIES_LIMIT, label: "maxEntries" }),
    maxBytes: intSetting({ value: raw.maxBytes, fallback: DEFAULT_MESSAGES_MAX_BYTES, min: 0, max: Number.MAX_SAFE_INTEGER, label: "maxBytes" }),
    flushTimeoutMs: intSetting({ value: raw.flushTimeoutMs, fallback: DEFAULT_MESSAGES_FLUSH_TIMEOUT_MS, min: 1, max: MAX_FLUSH_TIMEOUT_MS, label: "flushTimeoutMs" }),
    logger: parseLogger(raw.logger),
    secrets: parseSecrets(raw.secrets),
  };
  return Object.freeze(settings);
}
