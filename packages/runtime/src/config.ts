// SPDX-License-Identifier: MPL-2.0
/**
 * Runtime configuration loading, validation and redacted summaries.
 * Reads only the explicit `ROOST_*` allowlist; unknown `ROOST_*` keys are
 * rejected. Error messages never include raw configuration values.
 */
import { DEFAULT_QQ_FACE_IMAGE_SIZE, normalizeFaceImageSize } from "@roost/qq-face";
import { parseIdentity } from "@roost/sdk";
import { RuntimeError } from "./errors.js";

export type RuntimeMode = "qq" | "local";
export type AdapterId = "local" | "qq";
export type FaceImagesMode = "auto" | "off";
/** Vision negotiation for multimodal chat input (task 044). */
export type AiVisionMode = "auto" | "off";
/** Full message archive mode (`messages@1`); `auto` mounts the built-in archive. */
export type MessagesArchiveMode = "auto" | "off";
/** Optional sticker gallery module switch. */
export type StickerGalleryMode = "off" | "auto";

export const DEFAULT_CHAT_BOT_ID = "local-bot";
export const DEFAULT_READY_TIMEOUT_MS = 15_000;
export const DEFAULT_DATA_DIR_LABEL = "~/.roost";
export const DEFAULT_MESSAGES_ARCHIVE: MessagesArchiveMode = "auto";
export const DEFAULT_MESSAGES_RETENTION_DAYS = 90;
export const DEFAULT_MESSAGES_MAX_ENTRIES = 100_000;
export const MAX_MESSAGES_RETENTION_DAYS = 36_500;
export const MAX_MESSAGES_ENTRIES = 10_000_000;
export const DEFAULT_STICKER_MAX_PER_HOUR = 30;
export const DEFAULT_STICKER_MAX_ENTRIES = 500;

export const RUNTIME_ENV_KEYS = [
  "ROOST_AI_BASE_URL",
  "ROOST_AI_API_KEY",
  "ROOST_AI_MODEL",
  "ROOST_AI_TIMEOUT_MS",
  "ROOST_AI_MAX_RETRIES",
  "ROOST_AI_VISION",
  "ROOST_QQ_APP_ID",
  "ROOST_QQ_CLIENT_SECRET",
  "ROOST_QQ_FACE_IMAGES",
  "ROOST_QQ_FACE_IMAGE_SIZE",
  "ROOST_STICKER_GALLERY",
  "ROOST_STICKER_GALLERY_MAX_PER_HOUR",
  "ROOST_STICKER_GALLERY_MAX_ENTRIES",
  "ROOST_DATA_DIR",
  "ROOST_OWNERS",
  "ROOST_ADMINS",
  "ROOST_GROUP_DEFAULT_ENABLED",
  "ROOST_CHAT_BOT_ID",
  "ROOST_SYSTEM_PROMPT",
  "ROOST_READY_TIMEOUT_MS",
  "ROOST_MESSAGES_ARCHIVE",
  "ROOST_MESSAGES_RETENTION_DAYS",
  "ROOST_MESSAGES_MAX_ENTRIES",
] as const;

const KNOWN_ENV = new Set<string>(RUNTIME_ENV_KEYS);
const BOOL_TEXT: Record<string, boolean> = { true: true, "1": true, false: false, "0": false };

export interface AiRuntimeConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** "auto" (default) sends image parts; "off" replaces them with alt placeholders. */
  vision: AiVisionMode;
}

export interface QqRuntimeConfig {
  appId: string;
  clientSecret: string;
}

export interface FaceImagesRuntimeConfig {
  mode: FaceImagesMode;
  /** Inline face image size in px (integer 8–32; default 20). */
  size: number;
}

export interface MessagesRuntimeConfig {
  archive: MessagesArchiveMode;
  /** Days to retain archived messages; `0` disables age expiry. */
  retentionDays: number;
  /** Max archived rows; `0` disables the entry quota. */
  maxEntries: number;
}

export interface StickerGalleryRuntimeConfig {
  mode: StickerGalleryMode;
  maxPerHour: number;
  maxEntries: number;
}

export interface RuntimeConfigSummary {
  mode: RuntimeMode;
  model: string;
  baseUrl: string;
  dataDir: string;
  owners: number;
  admins: number;
  adapters: AdapterId[];
  groupDefaultEnabled: boolean;
  chatBotId: string;
  aiVision: AiVisionMode;
  qqFaceImages: FaceImagesMode;
  qqFaceImageSize: number;
  messagesArchive: MessagesArchiveMode;
  messagesRetentionDays: number;
  messagesMaxEntries: number;
  stickerGallery: StickerGalleryMode;
  stickerMaxPerHour: number;
  stickerMaxEntries: number;
  modules: string[];
}

export interface ResolvedRuntimeConfig {
  mode: RuntimeMode;
  ai: AiRuntimeConfig;
  qq?: QqRuntimeConfig;
  dataDir?: string;
  owners: string[];
  admins: string[];
  groupDefaultEnabled: boolean;
  chatBotId: string;
  systemPrompt?: string;
  readyTimeoutMs: number;
  adapters: AdapterId[];
  faceImages: FaceImagesRuntimeConfig;
  messages: MessagesRuntimeConfig;
  stickerGallery: StickerGalleryRuntimeConfig;
  summary: RuntimeConfigSummary;
}

export interface RuntimeConfigOverrides {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  vision: AiVisionMode;
  appId: string;
  clientSecret: string;
  dataDir: string;
  owners: string[];
  admins: string[];
  groupDefaultEnabled: boolean;
  chatBotId: string;
  systemPrompt: string;
  readyTimeoutMs: number;
  adapters: AdapterId[];
  faceImages: FaceImagesMode;
  faceImageSize: number;
  messagesArchive: MessagesArchiveMode;
  messagesRetentionDays: number;
  messagesMaxEntries: number;
  stickerGallery: StickerGalleryMode;
  stickerMaxPerHour: number;
  stickerMaxEntries: number;
}

export interface LoadRuntimeConfigInput {
  env: Record<string, string | undefined>;
  mode: RuntimeMode;
  overrides?: Partial<RuntimeConfigOverrides>;
}

interface TextField {
  value: unknown;
  label: string;
}

interface IntField extends TextField {
  min: number;
}

interface BoolField extends TextField {
  fallback: boolean;
}

interface PickSource {
  env: Record<string, string | undefined>;
  overrides: Partial<RuntimeConfigOverrides>;
  key: string;
  field: keyof RuntimeConfigOverrides;
}

function missing(label: string): never {
  throw new RuntimeError("ROOST-E-RUNTIME-001", `${label} is required and must be a non-empty string`);
}

function invalid(detail: string): never {
  throw new RuntimeError("ROOST-E-RUNTIME-002", detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(`${label} must be an object`);
  return value;
}

function checkUnknownEnv(env: Record<string, string | undefined>): void {
  for (const key of Object.keys(env)) {
    if (!key.startsWith("ROOST_") || KNOWN_ENV.has(key)) continue;
    invalid(`unknown configuration variable: ${key}`);
  }
}

function pick(source: PickSource): unknown {
  const overrideValue = source.overrides[source.field];
  return overrideValue !== undefined ? overrideValue : source.env[source.key];
}

function requiredText(field: TextField): string {
  if (typeof field.value !== "string" || field.value.trim().length === 0) missing(field.label);
  return field.value.trim();
}

function hasControlOrSpace(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 32 || code === 127) return true;
  }
  return false;
}

function isValidIdentityEntry(entry: string): boolean {
  if (entry.length === 0) return false;
  if (hasControlOrSpace(entry)) return false;
  return parseIdentity(entry) !== undefined;
}

function toIdentityEntries(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") {
    return value.trim().length === 0 ? [] : value.split(",").map((part) => part.trim());
  }
  if (Array.isArray(value)) return value.map((part) => (typeof part === "string" ? part : ""));
  invalid(`${label} must be a comma-separated string or string array`);
}

function parseIdentityList(field: TextField): string[] {
  const entries = toIdentityEntries(field.value, field.label);
  for (const entry of entries) {
    if (!isValidIdentityEntry(entry)) invalid(`${field.label} contains a malformed identity entry (expected platform:id or raw id)`);
  }
  return [...new Set(entries)];
}

function toNumericValue(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return Number.NaN;
}

function parseInteger(field: IntField): number | undefined {
  if (field.value === undefined) return undefined;
  const numeric = toNumericValue(field.value);
  if (!Number.isSafeInteger(numeric) || numeric < field.min) invalid(`${field.label} must be an integer >= ${field.min}`);
  return numeric;
}

function parseBoolean(field: BoolField): boolean {
  if (field.value === undefined) return field.fallback;
  if (typeof field.value === "boolean") return field.value;
  if (typeof field.value === "string" && Object.hasOwn(BOOL_TEXT, field.value)) return BOOL_TEXT[field.value]!;
  invalid(`${field.label} must be true or false`);
}

function tryParseUrl(text: string): URL {
  try {
    return new URL(text);
  } catch {
    invalid("ROOST_AI_BASE_URL must be a valid http(s) URL");
  }
}

function assertHttpUrl(url: URL): void {
  const protocolOk = url.protocol === "http:" || url.protocol === "https:";
  if (!protocolOk || url.hostname.length === 0) invalid("ROOST_AI_BASE_URL must use http(s) with a non-empty host");
}

function parseBaseUrl(value: unknown): string {
  const raw = requiredText({ value, label: "ROOST_AI_BASE_URL" });
  if (raw.includes("?") || raw.includes("#")) invalid("ROOST_AI_BASE_URL must not contain a query string or fragment");
  const trimmed = raw.replace(/\/+$/, "");
  assertHttpUrl(tryParseUrl(trimmed));
  return trimmed;
}

function displayOrigin(baseUrl: string): string {
  const url = new URL(baseUrl);
  return `${url.protocol}//${url.host}`;
}

function resolveAdapters(input: { mode: RuntimeMode; value: unknown }): AdapterId[] {
  if (input.value === undefined) return input.mode === "qq" ? ["qq"] : ["local"];
  if (!Array.isArray(input.value) || input.value.length === 0) invalid("adapters must be a non-empty array of local or qq");
  const items = input.value as unknown[];
  const invalidItem = items.some((item) => item !== "local" && item !== "qq");
  if (invalidItem) invalid('adapters entries must be "local" or "qq"');
  if (new Set(items).size !== items.length) invalid("adapters entries must not repeat");
  return [...(items as AdapterId[])];
}

function buildAi(env: Record<string, string | undefined>, overrides: Partial<RuntimeConfigOverrides>): AiRuntimeConfig {
  const baseUrl = parseBaseUrl(pick({ env, overrides, key: "ROOST_AI_BASE_URL", field: "baseUrl" }));
  const apiKey = requiredText({ value: pick({ env, overrides, key: "ROOST_AI_API_KEY", field: "apiKey" }), label: "ROOST_AI_API_KEY" });
  const model = requiredText({ value: pick({ env, overrides, key: "ROOST_AI_MODEL", field: "model" }), label: "ROOST_AI_MODEL" });
  const timeoutMs = parseInteger({ value: pick({ env, overrides, key: "ROOST_AI_TIMEOUT_MS", field: "timeoutMs" }), label: "ROOST_AI_TIMEOUT_MS", min: 1 });
  const maxRetries = parseInteger({ value: pick({ env, overrides, key: "ROOST_AI_MAX_RETRIES", field: "maxRetries" }), label: "ROOST_AI_MAX_RETRIES", min: 0 });
  const vision = buildVisionMode(pick({ env, overrides, key: "ROOST_AI_VISION", field: "vision" }));
  return {
    baseUrl,
    apiKey,
    model,
    vision,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(maxRetries === undefined ? {} : { maxRetries }),
  };
}

function buildQq(input: { env: Record<string, string | undefined>; overrides: Partial<RuntimeConfigOverrides>; required: boolean }): QqRuntimeConfig | undefined {
  if (!input.required) return undefined;
  const { env, overrides } = input;
  const appId = requiredText({ value: pick({ env, overrides, key: "ROOST_QQ_APP_ID", field: "appId" }), label: "ROOST_QQ_APP_ID" });
  const clientSecret = requiredText({ value: pick({ env, overrides, key: "ROOST_QQ_CLIENT_SECRET", field: "clientSecret" }), label: "ROOST_QQ_CLIENT_SECRET" });
  return { appId, clientSecret };
}

function buildDataDir(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) invalid("ROOST_DATA_DIR must be a non-empty path when set");
  return value.trim();
}

function buildChatBotId(value: unknown): string {
  const chatBotId = value === undefined ? DEFAULT_CHAT_BOT_ID : requiredText({ value, label: "ROOST_CHAT_BOT_ID" });
  if (hasControlOrSpace(chatBotId)) invalid("ROOST_CHAT_BOT_ID must not contain whitespace or control characters");
  return chatBotId;
}

function buildSystemPrompt(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") invalid("ROOST_SYSTEM_PROMPT must be a string");
  return value;
}

function buildFaceImagesMode(value: unknown): FaceImagesMode {
  if (value === undefined) return "auto";
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "auto" || trimmed === "off") return trimmed;
  }
  invalid('ROOST_QQ_FACE_IMAGES must be "auto" or "off"');
}

function buildVisionMode(value: unknown): AiVisionMode {
  if (value === undefined) return "auto";
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "auto" || trimmed === "off") return trimmed;
  }
  invalid('ROOST_AI_VISION must be "auto" or "off"');
}

function buildFaceImageSize(value: unknown): number {
  if (value === undefined) return DEFAULT_QQ_FACE_IMAGE_SIZE;
  const size = normalizeFaceImageSize(value);
  if (size === undefined) invalid(`ROOST_QQ_FACE_IMAGE_SIZE must be an integer between 8 and 32`);
  return size;
}

function buildMessagesArchiveMode(value: unknown): MessagesArchiveMode {
  if (value === undefined) return DEFAULT_MESSAGES_ARCHIVE;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "auto" || trimmed === "off") return trimmed;
  }
  invalid('ROOST_MESSAGES_ARCHIVE must be "auto" or "off"');
}

function buildMessagesRetentionDays(value: unknown): number {
  if (value === undefined) return DEFAULT_MESSAGES_RETENTION_DAYS;
  const days = parseInteger({ value, label: "ROOST_MESSAGES_RETENTION_DAYS", min: 0 });
  if (days === undefined || days > MAX_MESSAGES_RETENTION_DAYS) {
    invalid(`ROOST_MESSAGES_RETENTION_DAYS must be an integer between 0 and ${MAX_MESSAGES_RETENTION_DAYS}`);
  }
  return days;
}

function buildMessagesMaxEntries(value: unknown): number {
  if (value === undefined) return DEFAULT_MESSAGES_MAX_ENTRIES;
  const entries = parseInteger({ value, label: "ROOST_MESSAGES_MAX_ENTRIES", min: 0 });
  if (entries === undefined || entries > MAX_MESSAGES_ENTRIES) {
    invalid(`ROOST_MESSAGES_MAX_ENTRIES must be an integer between 0 and ${MAX_MESSAGES_ENTRIES}`);
  }
  return entries;
}

function buildMessagesConfig(
  env: Record<string, string | undefined>,
  overrides: Partial<RuntimeConfigOverrides>,
): MessagesRuntimeConfig {
  return {
    archive: buildMessagesArchiveMode(
      pick({ env, overrides, key: "ROOST_MESSAGES_ARCHIVE", field: "messagesArchive" }),
    ),
    retentionDays: buildMessagesRetentionDays(
      pick({ env, overrides, key: "ROOST_MESSAGES_RETENTION_DAYS", field: "messagesRetentionDays" }),
    ),
    maxEntries: buildMessagesMaxEntries(
      pick({ env, overrides, key: "ROOST_MESSAGES_MAX_ENTRIES", field: "messagesMaxEntries" }),
    ),
  };
}

function buildStickerGalleryMode(value: unknown): StickerGalleryMode {
  if (value === undefined) return "off";
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "off" || trimmed === "auto") return trimmed;
  }
  invalid('ROOST_STICKER_GALLERY must be "off" or "auto"');
}

function buildStickerGallery(input: { env: Record<string, string | undefined>; overrides: Partial<RuntimeConfigOverrides> }): StickerGalleryRuntimeConfig {
  const { env, overrides } = input;
  const mode = buildStickerGalleryMode(pick({ env, overrides, key: "ROOST_STICKER_GALLERY", field: "stickerGallery" }));
  const maxPerHour = parseInteger({
    value: pick({ env, overrides, key: "ROOST_STICKER_GALLERY_MAX_PER_HOUR", field: "stickerMaxPerHour" }),
    label: "ROOST_STICKER_GALLERY_MAX_PER_HOUR",
    min: 1,
  }) ?? DEFAULT_STICKER_MAX_PER_HOUR;
  const maxEntries = parseInteger({
    value: pick({ env, overrides, key: "ROOST_STICKER_GALLERY_MAX_ENTRIES", field: "stickerMaxEntries" }),
    label: "ROOST_STICKER_GALLERY_MAX_ENTRIES",
    min: 1,
  }) ?? DEFAULT_STICKER_MAX_ENTRIES;
  return { mode, maxPerHour, maxEntries };
}

export function buildRuntimeSummary(input: { config: Omit<ResolvedRuntimeConfig, "summary">; dataDir?: string }): RuntimeConfigSummary {
  const { config, dataDir } = input;
  const adapterModules = config.adapters.map((id) => (id === "local" ? "adapter-local" : "adapter-qq-official"));
  return {
    mode: config.mode,
    model: config.ai.model,
    baseUrl: displayOrigin(config.ai.baseUrl),
    dataDir: dataDir ?? config.dataDir ?? DEFAULT_DATA_DIR_LABEL,
    owners: config.owners.length,
    admins: config.admins.length,
    adapters: [...config.adapters],
    groupDefaultEnabled: config.groupDefaultEnabled,
    chatBotId: config.chatBotId,
    aiVision: config.ai.vision,
    qqFaceImages: config.faceImages.mode,
    qqFaceImageSize: config.faceImages.size,
    messagesArchive: config.messages.archive,
    messagesRetentionDays: config.messages.retentionDays,
    messagesMaxEntries: config.messages.maxEntries,
    stickerGallery: config.stickerGallery.mode,
    stickerMaxPerHour: config.stickerGallery.maxPerHour,
    stickerMaxEntries: config.stickerGallery.maxEntries,
    modules: [
      "host-node",
      "storage-sqlite",
      "filestore",
      "session-builtin",
      ...(config.messages.archive === "auto" ? ["messages-builtin"] : []),
      "ai-provider-openai-compatible",
      "agent-command",
      ...(config.stickerGallery.mode === "auto" ? ["sticker-gallery"] : []),
      ...adapterModules,
    ],
  };
}

function resolveCommon(env: Record<string, string | undefined>, overrides: Partial<RuntimeConfigOverrides>, mode: RuntimeMode): Omit<ResolvedRuntimeConfig, "ai" | "qq" | "summary"> {
  return {
    mode,
    dataDir: buildDataDir(pick({ env, overrides, key: "ROOST_DATA_DIR", field: "dataDir" })),
    owners: parseIdentityList({ value: pick({ env, overrides, key: "ROOST_OWNERS", field: "owners" }), label: "ROOST_OWNERS" }),
    admins: parseIdentityList({ value: pick({ env, overrides, key: "ROOST_ADMINS", field: "admins" }), label: "ROOST_ADMINS" }),
    groupDefaultEnabled: parseBoolean({
      value: pick({ env, overrides, key: "ROOST_GROUP_DEFAULT_ENABLED", field: "groupDefaultEnabled" }),
      label: "ROOST_GROUP_DEFAULT_ENABLED",
      fallback: true,
    }),
    chatBotId: buildChatBotId(pick({ env, overrides, key: "ROOST_CHAT_BOT_ID", field: "chatBotId" })),
    systemPrompt: buildSystemPrompt(pick({ env, overrides, key: "ROOST_SYSTEM_PROMPT", field: "systemPrompt" })),
    readyTimeoutMs: parseInteger({
      value: pick({ env, overrides, key: "ROOST_READY_TIMEOUT_MS", field: "readyTimeoutMs" }),
      label: "ROOST_READY_TIMEOUT_MS",
      min: 1,
    }) ?? DEFAULT_READY_TIMEOUT_MS,
    adapters: resolveAdapters({ mode, value: overrides.adapters }),
    faceImages: buildFaceImages({ env, overrides }),
    messages: buildMessagesConfig(env, overrides),
    stickerGallery: buildStickerGallery({ env, overrides }),
  };
}

function buildFaceImages(input: { env: Record<string, string | undefined>; overrides: Partial<RuntimeConfigOverrides> }): FaceImagesRuntimeConfig {
  const mode = buildFaceImagesMode(pick({ env: input.env, overrides: input.overrides, key: "ROOST_QQ_FACE_IMAGES", field: "faceImages" }));
  const size = buildFaceImageSize(pick({ env: input.env, overrides: input.overrides, key: "ROOST_QQ_FACE_IMAGE_SIZE", field: "faceImageSize" }));
  return { mode, size };
}

export function loadRuntimeConfig(input: LoadRuntimeConfigInput): ResolvedRuntimeConfig {
  requireRecord(input, "loadRuntimeConfig input");
  const env = requireRecord(input.env, "env") as Record<string, string | undefined>;
  const overrides = (input.overrides === undefined ? {} : requireRecord(input.overrides, "overrides")) as Partial<RuntimeConfigOverrides>;
  if (input.mode !== "qq" && input.mode !== "local") invalid('mode must be "qq" or "local"');
  checkUnknownEnv(env);
  const common = resolveCommon(env, overrides, input.mode);
  const ai = buildAi(env, overrides);
  const qq = buildQq({ env, overrides, required: input.mode === "qq" || common.adapters.includes("qq") });
  const partial: Omit<ResolvedRuntimeConfig, "summary"> = { ...common, ai, ...(qq === undefined ? {} : { qq }) };
  return { ...partial, summary: buildRuntimeSummary({ config: partial }) };
}
