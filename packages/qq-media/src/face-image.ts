// SPDX-License-Identifier: MPL-2.0
/**
 * On-demand QQ face image resolver: local directory override → dataDir disk
 * cache → whitelisted https download (QFace, 128x128). Images belong to
 * Tencent and are never bundled; downloads are bounded and cached with
 * TTL/LRU bounds plus a short negative cache. Every dependency (fetch/fs/
 * clock/timers) is injectable; no global state.
 */
import {
  QQ_FACE_IMAGE_ALLOWED_HOSTS,
  QQ_FACE_IMAGE_MAX_ID,
  faceImageUrl,
  sanitizeSummary,
  type ImageMime,
  type MediaFs,
} from "@roost/qq-face";
import {
  readCachedImage,
  readLocalImage,
  writeCachedImage,
  type CachedImageResult,
  type FaceCacheConfig,
} from "./face-cache.js";
import {
  downloadFaceImage,
  type FaceDownloadConfig,
  type FaceDownloadSession,
  type FaceDownloadTimers,
} from "./face-download.js";

export type QQFaceImageMode = "auto" | "off";

export interface FaceImageResolveResult {
  ok: boolean;
  bytes?: Uint8Array;
  mime?: ImageMime;
  source?: "local" | "cache" | "download";
  reason?: string;
}

export interface FaceImageServiceTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface FaceImageServiceOptions {
  mode?: QQFaceImageMode;
  /** Operator-provided directory with `<faceId>.png` / `<faceId>.jpg` overrides. */
  localDir?: string;
  /** Explicit cache directory; defaults to `<dataDir>/qq-face-images`. */
  cacheDir?: string;
  dataDir?: string;
  fs?: MediaFs;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timers?: FaceImageServiceTimers;
  timeoutMs?: number;
  maxBytes?: number;
  maxDimension?: number;
  maxRedirects?: number;
  allowedHosts?: readonly string[];
  negativeTtlMs?: number;
  cacheTtlMs?: number;
  maxCacheFiles?: number;
  maxCacheBytes?: number;
  maxNegativeEntries?: number;
  log?: (...args: unknown[]) => void;
}

export interface FaceImageService {
  readonly mode: QQFaceImageMode;
  readonly localDir?: string;
  readonly cacheDir?: string;
  resolve(input: { faceId: number; name?: string }): Promise<FaceImageResolveResult>;
  dispose(): void;
}

interface ResolvedFaceImageConfig {
  mode: QQFaceImageMode;
  localDir: string | undefined;
  cacheDir: string | undefined;
  cache: FaceCacheConfig;
  download: FaceDownloadConfig;
  negativeTtlMs: number;
  maxNegativeEntries: number;
}

interface ServiceContext {
  config: ResolvedFaceImageConfig;
  negative: Map<number, number>;
  inflight: Map<number, Promise<FaceImageResolveResult>>;
  session: FaceDownloadSession;
  isDisposed: () => boolean;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_DIMENSION = 2048;
const DEFAULT_MAX_REDIRECTS = 2;
const DEFAULT_NEGATIVE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_CACHE_FILES = 64;
const DEFAULT_MAX_CACHE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_NEGATIVE = 256;

const DEFAULT_TIMERS: FaceImageServiceTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function failed(reason: string): FaceImageResolveResult {
  return { ok: false, reason };
}

function positive(input: { value: unknown; fallback: number }): number {
  if (typeof input.value !== "number") return input.fallback;
  if (!Number.isFinite(input.value)) return input.fallback;
  if (input.value <= 0) return input.fallback;
  return input.value;
}

function nonNegative(input: { value: unknown; fallback: number }): number {
  if (typeof input.value !== "number") return input.fallback;
  if (!Number.isFinite(input.value)) return input.fallback;
  return input.value >= 0 ? input.value : input.fallback;
}

function trimTrailingSlash(input: { path: string }): string {
  return input.path.replace(/[\\/]+$/, "");
}

function nonEmptyDir(input: { value: unknown }): string | undefined {
  if (typeof input.value !== "string") return undefined;
  const trimmed = input.value.trim();
  if (trimmed.length === 0) return undefined;
  return trimTrailingSlash({ path: trimmed });
}

function resolveCacheDir(input: { options: FaceImageServiceOptions; dataDir: string | undefined }): string | undefined {
  const explicit = nonEmptyDir({ value: input.options.cacheDir });
  if (explicit !== undefined) return explicit;
  if (input.dataDir === undefined) return undefined;
  return `${trimTrailingSlash({ path: input.dataDir })}/qq-face-images`;
}

function resolveConfig(options: FaceImageServiceOptions): ResolvedFaceImageConfig {
  const timers = options.timers ?? DEFAULT_TIMERS;
  const log = options.log ?? (() => {});
  const dataDir = nonEmptyDir({ value: options.dataDir });
  const localDir = nonEmptyDir({ value: options.localDir });
  const cacheDir = resolveCacheDir({ options, dataDir });
  const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
  const cache: FaceCacheConfig = {
    fs: options.fs,
    localDir,
    cacheDir,
    maxBytes: positive({ value: options.maxBytes, fallback: DEFAULT_MAX_BYTES }),
    maxDimension: positive({ value: options.maxDimension, fallback: DEFAULT_MAX_DIMENSION }),
    cacheTtlMs: positive({ value: options.cacheTtlMs, fallback: DEFAULT_CACHE_TTL_MS }),
    maxCacheFiles: positive({ value: options.maxCacheFiles, fallback: DEFAULT_MAX_CACHE_FILES }),
    maxCacheBytes: positive({ value: options.maxCacheBytes, fallback: DEFAULT_MAX_CACHE_BYTES }),
    now: options.now ?? Date.now,
    log,
  };
  const download: FaceDownloadConfig = {
    fetchImpl,
    timers,
    timeoutMs: positive({ value: options.timeoutMs, fallback: DEFAULT_TIMEOUT_MS }),
    maxBytes: cache.maxBytes,
    maxDimension: cache.maxDimension,
    maxRedirects: nonNegative({ value: options.maxRedirects, fallback: DEFAULT_MAX_REDIRECTS }),
    allowedHosts: options.allowedHosts ?? QQ_FACE_IMAGE_ALLOWED_HOSTS,
    log,
  };
  return {
    mode: options.mode === "off" ? "off" : "auto",
    localDir,
    cacheDir,
    cache,
    download,
    negativeTtlMs: positive({ value: options.negativeTtlMs, fallback: DEFAULT_NEGATIVE_TTL_MS }),
    maxNegativeEntries: positive({ value: options.maxNegativeEntries, fallback: DEFAULT_MAX_NEGATIVE }),
  };
}

function clearTimerHandle(input: { handle: unknown; session: FaceDownloadSession; timers: FaceImageServiceTimers }): void {
  if (!input.session.timers.has(input.handle)) return;
  input.session.timers.delete(input.handle);
  input.timers.clearTimeout(input.handle);
}

function readResolvableFaceId(input: unknown): number | undefined {
  if (input === null) return undefined;
  if (typeof input !== "object") return undefined;
  const faceId = (input as { faceId?: unknown }).faceId;
  if (typeof faceId !== "number") return undefined;
  if (!Number.isSafeInteger(faceId)) return undefined;
  if (faceId < 0) return undefined;
  if (faceId > QQ_FACE_IMAGE_MAX_ID) return undefined;
  return faceId;
}

function fromCached(input: { result: CachedImageResult }): FaceImageResolveResult {
  if (!input.result.ok) return failed(input.result.reason);
  return { ok: true, bytes: input.result.bytes, mime: input.result.mime, source: input.result.source };
}

function rememberFailure(input: { context: ServiceContext; faceId: number }): void {
  const now = input.context.config.cache.now();
  input.context.negative.delete(input.faceId);
  input.context.negative.set(input.faceId, now + input.context.config.negativeTtlMs);
  while (input.context.negative.size > input.context.config.maxNegativeEntries) {
    const oldest = input.context.negative.keys().next().value;
    if (oldest === undefined) break;
    input.context.negative.delete(oldest);
  }
}

async function resolveUncached(input: { context: ServiceContext; faceId: number }): Promise<FaceImageResolveResult> {
  const { config, session } = input.context;
  const local = await readLocalImage({ config: config.cache, faceId: input.faceId });
  if (local !== undefined) return fromCached({ result: local });
  const cached = await readCachedImage({ config: config.cache, faceId: input.faceId });
  if (cached !== undefined) return fromCached({ result: cached });
  const url = faceImageUrl({ faceId: input.faceId });
  if (url === undefined) return failed("invalid-id");
  const downloaded = await downloadFaceImage({ url, config: config.download, session });
  if (!downloaded.ok) return failed(downloaded.reason);
  await writeCachedImage({ config: config.cache, faceId: input.faceId, bytes: downloaded.bytes, mime: downloaded.mime });
  return { ok: true, bytes: downloaded.bytes, mime: downloaded.mime, source: "download" };
}

function startResolve(input: { context: ServiceContext; faceId: number }): Promise<FaceImageResolveResult> {
  let promise: Promise<FaceImageResolveResult>;
  promise = resolveUncached(input)
    .then((result) => {
      if (!result.ok) rememberFailure(input);
      return result;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      input.context.config.download.log("qq-face image resolve failed", sanitizeSummary({ text: message, limit: 120 }));
      rememberFailure(input);
      return failed("internal");
    })
    .finally(() => {
      if (input.context.inflight.get(input.faceId) === promise) input.context.inflight.delete(input.faceId);
    });
  input.context.inflight.set(input.faceId, promise);
  return promise;
}

async function resolveFace(input: {
  context: ServiceContext;
  request: { faceId: number; name?: string };
}): Promise<FaceImageResolveResult> {
  const { context } = input;
  if (context.isDisposed()) return failed("disposed");
  if (context.config.mode === "off") return failed("disabled");
  const faceId = readResolvableFaceId(input.request);
  if (faceId === undefined) return failed("invalid-id");
  const negativeUntil = context.negative.get(faceId);
  if (negativeUntil !== undefined) {
    if (context.config.cache.now() < negativeUntil) return failed("negative-cache");
    context.negative.delete(faceId);
  }
  const pending = context.inflight.get(faceId);
  if (pending !== undefined) return pending;
  return startResolve({ context, faceId });
}

function abortQuietly(input: { controller: AbortController }): void {
  try {
    input.controller.abort();
  } catch {
    /* ignore abort failures */
  }
}

function disposeService(input: { context: ServiceContext; setDisposed: () => void }): void {
  input.setDisposed();
  for (const controller of input.context.session.controllers) abortQuietly({ controller });
  input.context.session.controllers.clear();
  for (const handle of [...input.context.session.timers]) {
    clearTimerHandle({ handle, session: input.context.session, timers: input.context.config.download.timers });
  }
  input.context.inflight.clear();
  input.context.negative.clear();
}

export function createFaceImageService(options: FaceImageServiceOptions = {}): FaceImageService {
  const config = resolveConfig(options);
  let disposed = false;
  const context: ServiceContext = {
    config,
    negative: new Map<number, number>(),
    inflight: new Map<number, Promise<FaceImageResolveResult>>(),
    session: { controllers: new Set<AbortController>(), timers: new Set<unknown>(), clearTimer: () => {} },
    isDisposed: () => disposed,
  };
  context.session.clearTimer = (handle) => clearTimerHandle({ handle, session: context.session, timers: config.download.timers });
  return {
    mode: config.mode,
    ...(config.localDir === undefined ? {} : { localDir: config.localDir }),
    ...(config.cacheDir === undefined ? {} : { cacheDir: config.cacheDir }),
    resolve: (request) => resolveFace({ context, request }),
    dispose: () => disposeService({ context, setDisposed: () => { disposed = true; } }),
  };
}
