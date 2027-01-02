// SPDX-License-Identifier: MPL-2.0
/**
 * Task 044 (moved from adapter-qq-official): secure in-memory attachment
 * download + `attachments.resolve@1` (R-006/R-009): https-only allowlisted
 * URLs, manual redirects re-validated per hop, bounded timeout/byte caps
 * with incremental abort, in-memory only, magic-byte sniffing (impostors
 * rejected), bounded UTF-8 text extraction; best-effort files.store@1
 * put+retain, errors never throw, no URL/payload logs.
 */
import { type AttachmentContent, type AttachmentResolveService, type FilesStoreService, type MessageAttachment } from "@roost/sdk";
import { DEFAULT_ATTACHMENT_HOSTS } from "./attachments.js";

export type AttachmentMode = "auto" | "off";

export const DEFAULT_ATTACHMENT_TIMEOUT_MS = 10_000;
export const DEFAULT_ATTACHMENT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_ATTACHMENT_MAX_FILE_BYTES = 1024 * 1024;
/** Prompt budget for one extracted file text (code points, surrogate-safe). */
export const MAX_FILE_TEXT_CHARS = 20_000;
const MAX_REDIRECT_HOPS = 2;
const BASE64_CHUNK = 0x8000;
/** Hard stop for body reads/cancels past the fetch timeout (062 #57-08). */
const READ_SAFETY_MS = 2_000;
/** `reader.cancel()` races a bounded timer (R-009 §4 / R-010 §10 ≤200ms). */
const DEFAULT_CANCEL_TIMEOUT_MS = 200;
const DEFAULT_SHARE_TTL_MS = 60_000;
const DEFAULT_SHARE_MAX_ENTRIES = 64;
const DEFAULT_USAGE_TTL_MS = 600_000;
const USAGE_LEDGER_MAX_ENTRIES = 1024;
const CLAIMED_KEYS_MAX = 512;
const USAGE_REF_ID_MAX = 256;

/** Structured ownership identity for one inbound attachment usage (062 #57-07). */
export interface AttachmentUsageIdentity { platform: string; botId: string; messageId: string; attachmentIndex: number }

/**
 * Collision-free usage refId: length-prefixed fields (R-006 — never bare
 * concatenation), capped at the filestore refId limit; `undefined` means the
 * identity is unusable and the caller must fall back to legacy behavior.
 */
export function attachmentUsageKey(input: AttachmentUsageIdentity): string | undefined {
  for (const field of [input.platform, input.botId, input.messageId]) {
    if (typeof field !== "string") return undefined;
    if (field.length === 0) return undefined;
  }
  if (!Number.isSafeInteger(input.attachmentIndex)) return undefined;
  if (input.attachmentIndex < 0) return undefined;
  const { platform, botId, messageId, attachmentIndex } = input;
  const key = `${platform.length}:${platform}:${botId.length}:${botId}:${messageId.length}:${messageId}:${attachmentIndex}`;
  return key.length <= USAGE_REF_ID_MAX ? key : undefined;
}

export interface ResolvedAttachmentOptions { mode: AttachmentMode; hostAllowlist: readonly string[]; timeoutMs: number; maxImageBytes: number; maxFileBytes: number }

export interface AttachmentOptionsInput { mode?: unknown; hostAllowlist?: unknown; timeoutMs?: unknown; maxImageBytes?: unknown; maxFileBytes?: unknown }

function failConfig(detail: string): never {
  throw new Error(`adapter-qq-official: attachments config invalid: ${detail}`);
}

function boundedInt(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number") failConfig(`${label} must be a positive integer`);
  if (!Number.isSafeInteger(value) || value <= 0) failConfig(`${label} must be a positive integer`);
  return value;
}

/** Validate raw options and merge defaults (fail-closed on invalid input). */
export function resolveAttachmentOptions(input: AttachmentOptionsInput = {}): ResolvedAttachmentOptions {
  const mode = input.mode === undefined ? "auto" : input.mode;
  if (mode !== "auto" && mode !== "off") failConfig('mode must be "auto" or "off"');
  let hostAllowlist: string[] = [...DEFAULT_ATTACHMENT_HOSTS];
  if (input.hostAllowlist !== undefined) {
    if (!Array.isArray(input.hostAllowlist) || input.hostAllowlist.some((host) => typeof host !== "string")) failConfig("hostAllowlist must be an array of strings");
    const extra = (input.hostAllowlist as string[]).map((host) => host.trim().toLowerCase()).filter((host) => host.length > 0 && host.length <= 253);
    hostAllowlist = [...new Set([...hostAllowlist, ...extra])];
  }
  return {
    mode,
    hostAllowlist,
    timeoutMs: boundedInt(input.timeoutMs, DEFAULT_ATTACHMENT_TIMEOUT_MS, "timeoutMs"),
    maxImageBytes: boundedInt(input.maxImageBytes, DEFAULT_ATTACHMENT_MAX_IMAGE_BYTES, "maxImageBytes"),
    maxFileBytes: boundedInt(input.maxFileBytes, DEFAULT_ATTACHMENT_MAX_FILE_BYTES, "maxFileBytes"),
  };
}
/** Lowercase host allowlist for inbound URL validation (defaults + extras). */
export function inboundAttachmentAllowlist(extraHosts: unknown): readonly string[] {
  if (extraHosts === undefined) return DEFAULT_ATTACHMENT_HOSTS;
  if (!Array.isArray(extraHosts) || extraHosts.some((host) => typeof host !== "string")) failConfig("hostAllowlist must be an array of strings");
  const extra = (extraHosts as string[]).map((host) => host.trim().toLowerCase()).filter((host) => host.length > 0);
  return [...new Set([...DEFAULT_ATTACHMENT_HOSTS, ...extra])];
}

export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const IMAGE_MAGIC: readonly { mime: ImageMime; probe: readonly (readonly [number, number])[] }[] = [
  { mime: "image/png", probe: [[0, 0x89], [1, 0x50], [2, 0x4e], [3, 0x47]] }, { mime: "image/jpeg", probe: [[0, 0xff], [1, 0xd8], [2, 0xff]] },
  { mime: "image/gif", probe: [[0, 0x47], [1, 0x49], [2, 0x46], [3, 0x38]] },
  { mime: "image/webp", probe: [[0, 0x52], [1, 0x49], [2, 0x46], [3, 0x46], [8, 0x57], [9, 0x45], [10, 0x42], [11, 0x50]] },
];

/** Magic-byte sniffing for the image formats vision models accept. */
export function sniffImageMime(bytes: Uint8Array): ImageMime | undefined {
  if (bytes.byteLength < 12) return undefined;
  for (const candidate of IMAGE_MAGIC) {
    if (candidate.probe.every(([offset, expected]) => bytes[offset] === expected)) return candidate.mime;
  }
  return undefined;
}

const LEADING_SPACE_RE = /^[\s\uFEFF]+/;

/** HTML/active-markup impostor sniff: reject before any model sees it. */
export function looksLikeMarkup(bytes: Uint8Array): boolean {
  const head = Array.from(bytes.subarray(0, 64), (b) => String.fromCharCode(b)).join("").replace(LEADING_SPACE_RE, "").toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<svg") || head.startsWith("<script");
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK) binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK));
  return btoa(binary);
}

interface DownloadSuccess { ok: true; bytes: Uint8Array; contentType: string }
interface DownloadFailure { ok: false; reason: string }
type DownloadResult = DownloadSuccess | DownloadFailure;

function hopAllowed(input: { url: URL; allowlist: readonly string[] }): boolean {
  if (input.url.protocol !== "https:") return false;
  if (input.url.username.length > 0 || input.url.password.length > 0) return false;
  if (input.url.port.length > 0) return false;
  const host = input.url.hostname.toLowerCase();
  if (host.length === 0) return false;
  return input.allowlist.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

function joinBytes(input: { chunks: Uint8Array[]; total: number }): Uint8Array {
  const out = new Uint8Array(input.total);
  let offset = 0;
  for (const chunk of input.chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

function isRedirect(response: Response): boolean {
  return response.status >= 300 && response.status < 400;
}

function discardBody(response: Response): void {
  try { response.body?.cancel().catch(() => undefined); } catch { /* body already gone */ }
}

/** Bounded `reader.cancel()`: never waits longer than `timeoutMs` (R-009 §4). */
async function cancelBounded(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      reader.cancel().catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } catch { /* best-effort cleanup, errors swallowed */ }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

const READ_DEADLINE = new Error("read deadline");

type RedirectPhase = { ok: true; response: Response } | { ok: false; reason: string };

/** Manual redirect following; every hop is re-validated against the allowlist. */
async function followRedirects(input: { url: string; allowlist: readonly string[]; fetchImpl: typeof fetch; signal: AbortSignal }): Promise<RedirectPhase> {
  let target = new URL(input.url);
  if (!hopAllowed({ url: target, allowlist: input.allowlist })) return { ok: false, reason: "url not allowed" };
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const response = await input.fetchImpl(target.toString(), { redirect: "manual", signal: input.signal });
    if (!isRedirect(response)) return { ok: true, response };
    discardBody(response);
    const location = response.headers.get("location");
    if (location === null) return { ok: false, reason: "redirect without location" };
    const next = new URL(location, target);
    if (!hopAllowed({ url: next, allowlist: input.allowlist })) return { ok: false, reason: "redirect outside allowlist" };
    target = next;
  }
  return { ok: false, reason: "too many redirects" };
}

function contentLengthExceeds(input: { response: Response; maxBytes: number }): boolean {
  const declaredLength = Number(input.response.headers.get("content-length") ?? "0");
  return Number.isFinite(declaredLength) && declaredLength > input.maxBytes;
}

function responseContentType(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
}

type BodyResult = { ok: true; bytes: Uint8Array } | { ok: false; reason: string };

/**
 * Incremental body read that aborts as soon as the byte cap is exceeded and
 * always ends bounded: reads race a deadline (even when the underlying stream
 * ignores abort), and every exit path cancels the reader bounded (062 #57-08).
 */
/** Deadline promise with guaranteed timer cleanup; rejections are pre-caught. */
function readDeadline(deadlineMs: number): { promise: Promise<never>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(READ_DEADLINE), Math.max(0, deadlineMs - Date.now()));
  });
  promise.catch(() => undefined);
  return { promise, clear: () => { if (timer !== undefined) clearTimeout(timer); } };
}

async function readChunks(reader: ReadableStreamDefaultReader<Uint8Array>, maxBytes: number, deadline: Promise<never>): Promise<BodyResult> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const read = await Promise.race([reader.read(), deadline]);
    if (read.done) return { ok: true, bytes: joinBytes({ chunks, total }) };
    total += read.value.byteLength;
    if (total > maxBytes) return { ok: false, reason: "content too large" };
    chunks.push(read.value);
  }
}

async function readBodyCapped(input: { response: Response; maxBytes: number; deadlineMs: number; cancelTimeoutMs: number }): Promise<BodyResult> {
  const body = input.response.body;
  if (body === null) return { ok: false, reason: "empty body" };
  const reader = body.getReader();
  const deadline = readDeadline(input.deadlineMs);
  try {
    return await readChunks(reader, input.maxBytes, deadline.promise);
  } catch (error) {
    if (error === READ_DEADLINE) return { ok: false, reason: "timeout" };
    throw error;
  } finally {
    deadline.clear();
    await cancelBounded(reader, input.cancelTimeoutMs);
  }
}

/** Final-response gate: status, declared length, capped body read. Every early exit cancels the body. */
async function fetchValidated(input: { url: string; allowlist: readonly string[]; fetchImpl: typeof fetch; maxBytes: number; signal: AbortSignal; deadlineMs: number; cancelTimeoutMs: number }): Promise<DownloadResult> {
  const phase = await followRedirects({ url: input.url, allowlist: input.allowlist, fetchImpl: input.fetchImpl, signal: input.signal });
  if (!phase.ok) return phase;
  if (!phase.response.ok) {
    discardBody(phase.response);
    return { ok: false, reason: `http status ${phase.response.status}` };
  }
  if (contentLengthExceeds({ response: phase.response, maxBytes: input.maxBytes })) {
    discardBody(phase.response);
    return { ok: false, reason: "content too large" };
  }
  const body = await readBodyCapped({ response: phase.response, maxBytes: input.maxBytes, deadlineMs: input.deadlineMs, cancelTimeoutMs: input.cancelTimeoutMs });
  if (!body.ok) return body;
  return { ok: true, bytes: body.bytes, contentType: responseContentType(phase.response) };
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * Bounded in-memory download: manual redirect validation, content-length
 * pre-check, incremental size cap; failures are URL-free reasons. The whole
 * attempt races a hard deadline (`timeoutMs` + safety) so even fetches or
 * streams that ignore abort signals cannot hang the caller (062 #57-08).
 */
export async function downloadAttachment(input: { url: string; allowlist: readonly string[]; fetchImpl: typeof fetch; timeoutMs: number; maxBytes: number; signal?: AbortSignal; cancelTimeoutMs?: number; safetyMs?: number }): Promise<DownloadResult> {
  if (input.signal?.aborted) return { ok: false, reason: "cancelled" };
  const cancelTimeoutMs = input.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
  const deadlineMs = Date.now() + input.timeoutMs + (input.safetyMs ?? READ_SAFETY_MS);
  const controller = new AbortController();
  const onOuterAbort = (): void => controller.abort();
  input.signal?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<DownloadResult>((resolve) => {
    deadlineTimer = setTimeout(() => resolve({ ok: false, reason: "timeout" }), Math.max(0, deadlineMs - Date.now()));
  });
  try {
    const attempt = fetchValidated({ url: input.url, allowlist: input.allowlist, fetchImpl: input.fetchImpl, maxBytes: input.maxBytes, signal: controller.signal, deadlineMs, cancelTimeoutMs })
      .catch((error) => ({ ok: false as const, reason: isAbort(error) ? "timeout or cancelled" : "download failed" }));
    return await Promise.race([attempt, deadline]);
  } finally {
    clearTimeout(timer);
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    input.signal?.removeEventListener("abort", onOuterAbort);
  }
}

const CONTROL_KEEP_RE = /[^\u0009\u000a\u0020-\u007e\u00a0-\uffff]/g;
const INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\uFEFF]/g;
const LONE_SURROGATE_RE = /([\uD800-\uDBFF][\uDC00-\uDFFF])|[\uD800-\uDFFF]/g;

/** Sanitize extracted file text: strip controls (keep \n/\t) and surrogates. */
export function sanitizeFileText(input: { text: string }): string {
  return input.text
    .replace(LONE_SURROGATE_RE, (whole: string, pair?: string) => pair ?? "")
    .replace(INVISIBLE_RE, "")
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_KEEP_RE, "");
}

/** Code-point-bounded truncation that never splits a surrogate pair. */
export function truncateFileText(input: { text: string; maxChars: number }): { text: string; truncated: boolean } {
  if (input.text.length <= input.maxChars) return { text: input.text, truncated: false };
  return { text: `${[...input.text].slice(0, input.maxChars).join("")}\n…[内容已截断]`, truncated: true };
}

type FileTextPayload = { status: "ok"; text: string } | { status: "binary" } | { status: "empty" };

/** Decode + sanitize a downloaded file payload; rejects binary/markup/empty. */
function fileTextPayload(download: DownloadSuccess): FileTextPayload {
  if (download.bytes.includes(0) || looksLikeMarkup(download.bytes)) return { status: "binary" };
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(download.bytes);
  const sanitized = sanitizeFileText({ text: decoded });
  if (sanitized.trim().length === 0) return { status: "empty" };
  return { status: "ok", text: sanitized };
}

const TEXT_FILE_EXTENSIONS = [
  "txt", "md", "markdown", "csv", "tsv", "log", "json", "yaml", "yml", "xml", "ini", "conf", "toml",
  "ts", "js", "mjs", "cjs", "jsx", "tsx", "py", "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cs",
  "php", "sh", "bat", "ps1", "sql", "html", "css", "vue",
] as const;

const TEXT_TOP_MIMES = ["application/json", "application/yaml", "application/xml"] as const;

function filenameExtension(input: { filename: string }): string {
  const dot = input.filename.lastIndexOf(".");
  if (dot < 0) return "";
  return input.filename.slice(dot + 1).toLowerCase();
}

function declaredTypeSuggestsText(input: { contentType: string; filename: string }): boolean {
  if (input.contentType.startsWith("text/")) return true;
  if ((TEXT_TOP_MIMES as readonly string[]).includes(input.contentType)) return true;
  return (TEXT_FILE_EXTENSIONS as readonly string[]).includes(filenameExtension({ filename: input.filename }));
}

const TEXT_PAYLOAD_MIMES = ["application/json", "application/xml"] as const;

function fileTextMime(input: { contentType: string }): string {
  if (input.contentType.startsWith("text/")) return input.contentType;
  if ((TEXT_PAYLOAD_MIMES as readonly string[]).includes(input.contentType)) return input.contentType;
  return "text/plain";
}

export interface AttachmentResolverOptions { options: ResolvedAttachmentOptions; fetchImpl?: typeof fetch; filesStore?: () => FilesStoreService | undefined; log?: (...args: unknown[]) => void; now?: () => number; usageTtlMs?: number; shareTtlMs?: number; shareMaxEntries?: number; cancelTimeoutMs?: number }

export interface AttachmentSharedResolveRequest { attachment: MessageAttachment; messageId: string; platform: string; botId: string; attachmentIndex: number; signal?: AbortSignal }

export interface AttachmentResolver extends AttachmentResolveService {
  dispose(): void;
  /** Deduplicated resolution shared across consumers (062 #58-12). */
  resolveShared(request: AttachmentSharedResolveRequest): Promise<AttachmentContent | undefined>;
  /** Deterministic usage refId for a shared request (`undefined` = legacy). */
  usageKeyOf(request: Omit<AttachmentSharedResolveRequest, "attachment" | "signal">): string | undefined;
  /** Best-effort release of unclaimed usages of one message (062 #57-07). */
  releaseMessageUsages(identity: { platform: string; botId: string; messageId: string }): Promise<number>;
  /** Archive claims a usage after stamping so turn-end release skips it. */
  claimUsage(usageKey: string): boolean;
  /** Release TTL-expired unclaimed usages; returns the released count. */
  sweepExpired(now?: number): Promise<number>;
}

const UNSUPPORTED_REASONS: Partial<Record<MessageAttachment["kind"], string>> = { voice: "voice input is not supported yet", video: "video input is not supported yet", other: "attachment type is not supported for model input" };

interface ResolveRequest { attachment: MessageAttachment; messageId: string; signal?: AbortSignal; usage?: AttachmentUsageIdentity }

interface UsageLedgerEntry extends AttachmentUsageIdentity { key: string; ref: string; at: number }

export function createAttachmentResolver(input: AttachmentResolverOptions): AttachmentResolver {
  const options = input.options;
  const fetchImpl = input.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  let disposed = false;
  const log = input.log ?? (() => {});
  const now = input.now ?? (() => Date.now());
  const cancelTimeoutMs = input.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
  const usageTtlMs = input.usageTtlMs ?? DEFAULT_USAGE_TTL_MS;
  const shareTtlMs = input.shareTtlMs ?? DEFAULT_SHARE_TTL_MS;
  const shareMaxEntries = input.shareMaxEntries ?? DEFAULT_SHARE_MAX_ENTRIES;
  const usageLedger = new Map<string, UsageLedgerEntry>();
  const claimedKeys = new Map<string, true>();
  const shareInflight = new Map<string, Promise<AttachmentContent | undefined>>();
  const shareCache = new Map<string, { content: AttachmentContent; at: number }>();
  async function releaseUsageQuietly(entry: UsageLedgerEntry): Promise<boolean> {
    const store = input.filesStore?.();
    if (store === undefined) return false;
    try {
      await store.release({ ref: entry.ref, refKind: "message", refId: entry.key });
      return true;
    } catch (error) {
      log("attachment usage release failed (kept for retry)", String(error instanceof Error ? error.message : error).slice(0, 120));
      return false;
    }
  }
  function rememberClaimed(key: string): void {
    claimedKeys.set(key, true);
    if (claimedKeys.size <= CLAIMED_KEYS_MAX) return;
    const oldest = claimedKeys.keys().next().value;
    if (oldest !== undefined) claimedKeys.delete(oldest);
  }
  async function enforceUsageLedgerCap(): Promise<void> {
    while (usageLedger.size > USAGE_LEDGER_MAX_ENTRIES) {
      const ordered = [...usageLedger.values()].sort((a, b) => a.at - b.at);
      const victim = ordered[0];
      if (victim === undefined) return;
      await releaseUsageQuietly(victim);
      usageLedger.delete(victim.key);
    }
  }
  function rememberUsage(ref: string, usage: AttachmentUsageIdentity): void {
    const key = attachmentUsageKey(usage);
    if (key === undefined) return;
    if (claimedKeys.has(key)) return;
    usageLedger.set(key, { key, ref, at: now(), ...usage });
    void enforceUsageLedgerCap();
  }
  async function retainForPayload(store: FilesStoreService, ref: string, payload: { messageId: string; usage?: AttachmentUsageIdentity }): Promise<void> {
    const usageKey = payload.usage !== undefined ? attachmentUsageKey(payload.usage) : undefined;
    const refId = usageKey ?? payload.messageId;
    await store.retain({ ref, refKind: "message", refId });
    if (usageKey !== undefined && payload.usage !== undefined) rememberUsage(ref, payload.usage);
  }
  const describeStoreError = (error: unknown): string => String(error instanceof Error ? error.message : error).slice(0, 120);
  async function storePayload(payload: { bytes: Uint8Array; filename: string; contentType: string; messageId: string; usage?: AttachmentUsageIdentity }): Promise<string | undefined> {
    if (options.mode === "off") return undefined;
    if (payload.messageId.length === 0) return undefined;
    const store = input.filesStore?.();
    if (store === undefined) return undefined;
    try {
      const put = await store.put({
        kind: "inbound-attachment",
        bytes: payload.bytes,
        ...(payload.filename.length > 0 ? { filename: payload.filename } : {}),
        contentType: payload.contentType,
        meta: { _v: 1, source: "qq-inbound", messageId: payload.messageId },
      });
      await retainForPayload(store, put.ref, payload);
      return put.ref;
    } catch (error) {
      log("attachment store failed (continuing without ref)", describeStoreError(error));
      return undefined;
    }
  }
  async function downloadFor(input: { payload: ResolveRequest; maxBytes: number }): Promise<DownloadResult> {
    const url = input.payload.attachment.url;
    if (url === undefined) return { ok: false, reason: "no validated url" };
    return downloadAttachment({ url, allowlist: options.hostAllowlist, fetchImpl, timeoutMs: options.timeoutMs, maxBytes: input.maxBytes, signal: input.payload.signal, cancelTimeoutMs });
  }
  async function resolveImage(payload: ResolveRequest): Promise<AttachmentContent> {
    const download = await downloadFor({ payload, maxBytes: options.maxImageBytes });
    if (!download.ok) {
      log("attachment image download rejected", download.reason);
      return { status: "unsupported", kind: "image", reason: download.reason };
    }
    const mime = sniffImageMime(download.bytes);
    if (mime === undefined || looksLikeMarkup(download.bytes)) {
      return { status: "unsupported", kind: "image", reason: "content is not a supported image format" };
    }
    const ref = await storePayload({ bytes: download.bytes, filename: payload.attachment.filename, contentType: mime, messageId: payload.messageId, usage: payload.usage });
    return { status: "ok", kind: "image", mimeType: mime, dataUrl: `data:${mime};base64,${bytesToBase64(download.bytes)}`, bytes: download.bytes.byteLength, ...(ref !== undefined ? { ref } : {}) };
  }
  async function resolveFileText(payload: ResolveRequest): Promise<AttachmentContent> {
    const binaryReason = "binary or unsupported file type; text extraction not available";
    const attachment = { contentType: payload.attachment.contentType, filename: payload.attachment.filename };
    if (!declaredTypeSuggestsText(attachment)) {
      return { status: "unsupported", kind: "file", reason: binaryReason };
    }
    const download = await downloadFor({ payload, maxBytes: options.maxFileBytes });
    if (!download.ok) {
      log("attachment file download rejected", download.reason);
      return { status: "unsupported", kind: "file", reason: download.reason };
    }
    const extracted = fileTextPayload(download);
    if (extracted.status === "binary") return { status: "unsupported", kind: "file", reason: binaryReason };
    if (extracted.status === "empty") return { status: "unsupported", kind: "file", reason: "no readable text content" };
    const bounded = truncateFileText({ text: extracted.text, maxChars: MAX_FILE_TEXT_CHARS });
    const mime = fileTextMime({ contentType: download.contentType });
    const ref = await storePayload({ bytes: download.bytes, filename: payload.attachment.filename, contentType: mime, messageId: payload.messageId, usage: payload.usage });
    return {
      status: "ok",
      kind: "file-text",
      text: bounded.text,
      truncated: bounded.truncated,
      mimeType: mime,
      ...(ref !== undefined ? { ref } : {}),
    };
  }
  async function sweepExpiredUsages(at: number): Promise<number> {
    const due = [...usageLedger.values()].filter((entry) => at - entry.at >= usageTtlMs);
    let released = 0;
    for (const entry of due) {
      if (await releaseUsageQuietly(entry)) { usageLedger.delete(entry.key); released += 1; }
    }
    return released;
  }
  function isResolvable(attachment: MessageAttachment | undefined | null): boolean {
    if (attachment === undefined || attachment === null) return false;
    if (typeof attachment !== "object") return false;
    return attachment.url !== undefined;
  }
  async function resolveInternal(request: ResolveRequest): Promise<AttachmentContent | undefined> {
    if (disposed || options.mode === "off") return undefined;
    const attachment = request.attachment;
    if (!isResolvable(attachment)) return undefined;
    if (attachment.kind === "image") return resolveImage({ attachment, messageId: request.messageId, signal: request.signal, usage: request.usage });
    if (attachment.kind === "file") return resolveFileText({ attachment, messageId: request.messageId, signal: request.signal, usage: request.usage });
    return { status: "unsupported", kind: attachment.kind, reason: UNSUPPORTED_REASONS[attachment.kind] ?? "attachment type is not supported for model input" };
  }
  /** Fresh TTL-valid cache hit for a shared key, or `undefined` after eviction. */
  function cachedShared(key: string): AttachmentContent | undefined {
    const cached = shareCache.get(key);
    if (cached === undefined) return undefined;
    if (now() - cached.at < shareTtlMs) return cached.content;
    shareCache.delete(key);
    return undefined;
  }
  function trimShareCache(): void {
    if (shareCache.size <= shareMaxEntries) return;
    const oldest = shareCache.keys().next().value;
    if (oldest !== undefined) shareCache.delete(oldest);
  }
  function startSharedResolve(key: string, identity: AttachmentUsageIdentity, request: AttachmentSharedResolveRequest): Promise<AttachmentContent | undefined> {
    const pending = resolveInternal({ attachment: request.attachment, messageId: request.messageId, signal: request.signal, usage: identity }).then((content) => {
      shareInflight.delete(key);
      if (content === undefined) return undefined;
      if (content.status !== "ok") return content;
      shareCache.set(key, { content, at: now() });
      trimShareCache();
      return content;
    }, () => {
      shareInflight.delete(key);
      return undefined;
    });
    shareInflight.set(key, pending);
    return pending;
  }
  return {
    resolve(request: ResolveRequest): Promise<AttachmentContent | undefined> {
      return resolveInternal(request);
    },
    resolveShared(request: AttachmentSharedResolveRequest): Promise<AttachmentContent | undefined> {
      if (disposed || options.mode === "off") return Promise.resolve(undefined);
      const identity = { platform: request.platform, botId: request.botId, messageId: request.messageId, attachmentIndex: request.attachmentIndex };
      const key = attachmentUsageKey(identity);
      if (key === undefined) return resolveInternal({ attachment: request.attachment, messageId: request.messageId, signal: request.signal });
      void sweepExpiredUsages(now());
      const cached = cachedShared(key);
      if (cached !== undefined) return Promise.resolve(cached);
      const inflight = shareInflight.get(key);
      if (inflight !== undefined) return inflight;
      return startSharedResolve(key, identity, request);
    },
    usageKeyOf(request): string | undefined {
      return attachmentUsageKey({ platform: request.platform, botId: request.botId, messageId: request.messageId, attachmentIndex: request.attachmentIndex });
    },
    async releaseMessageUsages(identity: { platform: string; botId: string; messageId: string }): Promise<number> {
      await sweepExpiredUsages(now());
      const due = [...usageLedger.values()].filter((entry) => entry.platform === identity.platform && entry.botId === identity.botId && entry.messageId === identity.messageId);
      let released = 0;
      for (const entry of due) {
        if (await releaseUsageQuietly(entry)) { usageLedger.delete(entry.key); released += 1; }
      }
      return released;
    },
    claimUsage(usageKey: string): boolean {
      rememberClaimed(usageKey);
      const entry = usageLedger.get(usageKey);
      if (entry === undefined) return false;
      usageLedger.delete(usageKey);
      return true;
    },
    async sweepExpired(at = now()): Promise<number> {
      return sweepExpiredUsages(at);
    },
    dispose(): void {
      disposed = true;
      usageLedger.clear();
      claimedKeys.clear();
      shareInflight.clear();
      shareCache.clear();
    },
  };
}
