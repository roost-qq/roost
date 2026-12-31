// SPDX-License-Identifier: MPL-2.0
/**
 * QQ rich-media image uploader with a bounded LRU/TTL cache and in-flight
 * dedup. One upload attempt per call (no automatic retry storm); failures are
 * reported as `QQMediaError` with redacted, bounded messages that never carry
 * `file_data`, access tokens or client secrets.
 */
import { base64Encode, sanitizeSummary, sha256Hex, validateImageBytes } from "@roost/qq-face";
import { QQOpenApi, type QQFileUploadResult } from "./openapi.js";

export class QQMediaError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  constructor(input: { code: string; message: string; status?: number }) {
    super(input.message);
    this.name = "QQMediaError";
    this.code = input.code;
    this.status = input.status;
  }
}

export interface QQMediaUploaderOptions {
  token: () => Promise<string> | string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sha256?: (data: Uint8Array) => Promise<string> | string;
  maxEntries?: number;
  /** Upper bound for cached file_info lifetime (default 3 days). */
  maxTtlMs?: number;
  /** Safety skew subtracted from server ttl (default 60s). */
  skewMs?: number;
  maxUploadBytes?: number;
  maxDimension?: number;
  log?: (...args: unknown[]) => void;
}

export interface QQMediaUploadInput {
  scene: "group" | "c2c";
  target: string;
  bytes: Uint8Array;
  fileName?: string;
  mime?: string;
  contentHash?: string;
}

export interface QQMediaUploadResult {
  file_info: string;
  file_uuid?: string;
  ttl?: number;
  cached: boolean;
}

interface CacheEntry {
  file_info: string;
  file_uuid?: string;
  ttl?: number;
  expiresAt: number;
}

interface PreparedUpload {
  scene: "group" | "c2c";
  target: string;
  bytes: Uint8Array;
  fileName: string;
}

interface ValidatedResponse {
  file_info: string;
  file_uuid?: string;
  ttl?: number;
}

const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_MAX_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const DEFAULT_SKEW_MS = 60_000;
const DEFAULT_MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_DIMENSION = 2048;
const FILE_TYPE_IMAGE = 1;
const FILE_NAME_RE = /^[A-Za-z0-9._-]+$/;

function positiveInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number") return fallback;
  if (!Number.isSafeInteger(value)) return fallback;
  return value > 0 ? value : fallback;
}

function nonNegative(value: unknown, fallback: number): number {
  if (typeof value !== "number") return fallback;
  if (!Number.isFinite(value)) return fallback;
  return value >= 0 ? value : fallback;
}

function fileNameFor(input: { fileName?: string; mime?: string }): string {
  const fallback = input.mime === "image/jpeg" ? "face.jpg" : "face.png";
  const raw = typeof input.fileName === "string" ? input.fileName.trim() : "";
  if (raw.length === 0) return fallback;
  if (raw.length > 64) return fallback;
  return FILE_NAME_RE.test(raw) ? raw : fallback;
}

function malformed(message: string): QQMediaError {
  return new QQMediaError({ code: "malformed-response", message: `QQ media upload failed: ${message}` });
}

function validateScene(scene: unknown): "group" | "c2c" {
  if (scene === "group") return "group";
  if (scene === "c2c") return "c2c";
  throw new QQMediaError({ code: "invalid-scene", message: "QQ media upload failed: invalid scene" });
}

function validateTarget(target: unknown): string {
  if (typeof target !== "string") throw new QQMediaError({ code: "invalid-target", message: "QQ media upload failed: missing target" });
  if (target.length === 0) throw new QQMediaError({ code: "invalid-target", message: "QQ media upload failed: missing target" });
  return target;
}

function validateUploadBytes(input: { bytes: Uint8Array; maxBytes: number; maxDimension: number }): void {
  const validation = validateImageBytes({ bytes: input.bytes, maxBytes: input.maxBytes, maxDimension: input.maxDimension });
  if (validation.ok) return;
  throw new QQMediaError({ code: "invalid-image", message: `QQ media upload rejected: ${validation.reason}` });
}

function readFileInfo(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.trim().length === 0) return undefined;
  if (value.length > 4096) return undefined;
  return value;
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.length > 0 ? value : undefined;
}

function readTtl(value: unknown): { ok: true; ttl?: number } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (typeof value !== "number") return { ok: false };
  if (!Number.isFinite(value)) return { ok: false };
  if (value < 0) return { ok: false };
  return { ok: true, ttl: value };
}

function recordResponse(raw: QQFileUploadResult): Record<string, unknown> {
  if (raw === null) throw malformed("response is not an object");
  if (typeof raw !== "object") throw malformed("response is not an object");
  return raw as Record<string, unknown>;
}

function buildResponse(input: { fileInfo: string; ttl?: number; fileUuid?: string }): ValidatedResponse {
  const response: ValidatedResponse = { file_info: input.fileInfo };
  if (input.fileUuid !== undefined) response.file_uuid = input.fileUuid;
  if (input.ttl !== undefined) response.ttl = input.ttl;
  return response;
}

function validateUploadResponse(raw: QQFileUploadResult): ValidatedResponse {
  const record = recordResponse(raw);
  const fileInfo = readFileInfo(record.file_info);
  if (fileInfo === undefined) throw malformed("response has no file_info");
  const ttlResult = readTtl(record.ttl);
  if (!ttlResult.ok) throw malformed("invalid ttl");
  return buildResponse({
    fileInfo,
    ...(ttlResult.ttl === undefined ? {} : { ttl: ttlResult.ttl }),
    ...(readOptionalString(record.file_uuid) === undefined ? {} : { fileUuid: readOptionalString(record.file_uuid) }),
  });
}

export class QQMediaUploader {
  private readonly options: QQMediaUploaderOptions;
  private readonly api: QQOpenApi;
  private readonly maxEntries: number;
  private readonly maxTtlMs: number;
  private readonly skewMs: number;
  private readonly maxUploadBytes: number;
  private readonly maxDimension: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<QQMediaUploadResult>>();
  private disposed = false;

  constructor(options: QQMediaUploaderOptions) {
    this.options = options;
    this.api = new QQOpenApi({ token: options.token, baseUrl: options.baseUrl, fetchImpl: options.fetchImpl });
    this.maxEntries = positiveInteger(options.maxEntries, DEFAULT_MAX_ENTRIES);
    this.maxTtlMs = positiveInteger(options.maxTtlMs, DEFAULT_MAX_TTL_MS);
    this.skewMs = nonNegative(options.skewMs, DEFAULT_SKEW_MS);
    this.maxUploadBytes = positiveInteger(options.maxUploadBytes, DEFAULT_MAX_UPLOAD_BYTES);
    this.maxDimension = positiveInteger(options.maxDimension, DEFAULT_MAX_DIMENSION);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async hashOf(input: { bytes: Uint8Array; override?: string }): Promise<string> {
    if (typeof input.override === "string" && input.override.length > 0) return input.override;
    if (this.options.sha256) return String(await this.options.sha256(input.bytes));
    return sha256Hex({ bytes: input.bytes });
  }

  private cacheKey(input: { scene: string; target: string; hash: string }): string {
    return JSON.stringify([input.scene, input.target, "image", input.hash]);
  }

  private dropExpired(now: number): void {
    for (const [key, entry] of [...this.cache]) {
      if (now >= entry.expiresAt) this.cache.delete(key);
    }
  }

  private evictOldest(): void {
    const oldest = this.cache.keys().next().value;
    if (oldest !== undefined) this.cache.delete(oldest);
  }

  private prune(now: number): void {
    this.dropExpired(now);
    while (this.cache.size > this.maxEntries) this.evictOldest();
  }

  private store(input: { key: string; entry: CacheEntry }): void {
    this.cache.delete(input.key);
    this.cache.set(input.key, input.entry);
    this.prune(this.now());
  }

  private expiryFor(input: { ttl: number | undefined; now: number }): number {
    if (input.ttl === undefined) return input.now + this.maxTtlMs;
    if (input.ttl <= 0) return input.now + this.maxTtlMs;
    const remaining = Math.max(0, input.ttl * 1000 - this.skewMs);
    return input.now + Math.min(this.maxTtlMs, remaining);
  }

  private toResult(input: { entry: { file_info: string; file_uuid?: string; ttl?: number }; cached: boolean }): QQMediaUploadResult {
    const result: QQMediaUploadResult = { file_info: input.entry.file_info, cached: input.cached };
    if (input.entry.file_uuid !== undefined) result.file_uuid = input.entry.file_uuid;
    if (input.entry.ttl !== undefined) result.ttl = input.entry.ttl;
    return result;
  }

  private readCache(input: { key: string; now: number }): QQMediaUploadResult | undefined {
    const hit = this.cache.get(input.key);
    if (hit === undefined) return undefined;
    if (input.now >= hit.expiresAt) {
      this.cache.delete(input.key);
      return undefined;
    }
    this.cache.delete(input.key);
    this.cache.set(input.key, hit);
    return this.toResult({ entry: hit, cached: true });
  }

  private prepareInput(input: QQMediaUploadInput): PreparedUpload {
    const scene = validateScene(input.scene);
    const target = validateTarget(input.target);
    validateUploadBytes({ bytes: input.bytes, maxBytes: this.maxUploadBytes, maxDimension: this.maxDimension });
    return {
      scene,
      target,
      bytes: input.bytes,
      fileName: fileNameFor({ ...(input.fileName === undefined ? {} : { fileName: input.fileName }), ...(input.mime === undefined ? {} : { mime: input.mime }) }),
    };
  }

  private async upload(input: PreparedUpload): Promise<ValidatedResponse> {
    const payload = {
      file_type: FILE_TYPE_IMAGE,
      file_data: base64Encode({ bytes: input.bytes }),
      file_name: input.fileName,
      srv_send_msg: false,
    };
    try {
      const raw = input.scene === "group"
        ? await this.api.uploadGroupFile(input.target, payload)
        : await this.api.uploadPrivateFile(input.target, payload);
      return validateUploadResponse(raw);
    } catch (error) {
      if (error instanceof QQMediaError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new QQMediaError({
        code: "upload-failed",
        message: `QQ media upload failed: ${sanitizeSummary({ text: message, limit: 200 })}`,
      });
    }
  }

  private async uploadAndCache(input: { key: string; prepared: PreparedUpload }): Promise<QQMediaUploadResult> {
    try {
      const response = await this.upload(input.prepared);
      const uploadedAt = this.now();
      const expiresAt = this.expiryFor({ ttl: response.ttl, now: uploadedAt });
      if (expiresAt > uploadedAt) {
        const entry: CacheEntry = { file_info: response.file_info, expiresAt };
        if (response.file_uuid !== undefined) entry.file_uuid = response.file_uuid;
        if (response.ttl !== undefined) entry.ttl = response.ttl;
        this.store({ key: input.key, entry });
      }
      return this.toResult({ entry: response, cached: false });
    } finally {
      this.inflight.delete(input.key);
    }
  }

  /**
   * Upload image bytes for a group/C2C target. Caches `file_info` by content
   * hash per scene+target and deduplicates concurrent identical uploads.
   */
  async uploadImage(input: QQMediaUploadInput): Promise<QQMediaUploadResult> {
    if (this.disposed) throw new QQMediaError({ code: "disposed", message: "QQ media uploader is disposed" });
    const prepared = this.prepareInput(input);
    const hash = await this.hashOf({ bytes: prepared.bytes, ...(input.contentHash === undefined ? {} : { override: input.contentHash }) });
    const key = this.cacheKey({ scene: prepared.scene, target: prepared.target, hash });
    const now = this.now();
    const hit = this.readCache({ key, now });
    if (hit !== undefined) return hit;
    const pending = this.inflight.get(key);
    if (pending !== undefined) return pending;
    const promise = this.uploadAndCache({ key, prepared });
    this.inflight.set(key, promise);
    return promise;
  }

  /** Cached entry count (bounded by `maxEntries`). */
  get size(): number {
    this.prune(this.now());
    return this.cache.size;
  }

  /** Drop all cached `file_info` entries (keeps in-flight uploads). */
  clear(): void {
    this.cache.clear();
  }

  /** Dispose: clear cache and reject further uploads. */
  dispose(): void {
    this.disposed = true;
    this.cache.clear();
    this.inflight.clear();
  }
}
