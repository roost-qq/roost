// SPDX-License-Identifier: MPL-2.0
/**
 * Bounded face image downloader: https host whitelist, manual redirect
 * validation, timeout + abort, streaming byte cap, content-type and PNG/JPEG
 * validation. Never throws; returns a safe reason code.
 */
import { sanitizeSummary, validateImageBytes, type ImageMime } from "@roost/qq-face";

export interface FaceDownloadTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface FaceDownloadConfig {
  fetchImpl: typeof fetch | undefined;
  timers: FaceDownloadTimers;
  timeoutMs: number;
  maxBytes: number;
  maxDimension: number;
  maxRedirects: number;
  allowedHosts: readonly string[];
  log: (...args: unknown[]) => void;
}

export interface FaceDownloadSession {
  controllers: Set<AbortController>;
  timers: Set<unknown>;
  clearTimer(handle: unknown): void;
}

export type FaceDownloadResult =
  | { ok: true; bytes: Uint8Array; mime: ImageMime }
  | { ok: false; reason: string };

interface TimeoutState {
  timedOut: boolean;
  handle: unknown;
  armed: boolean;
}

interface DownloadRun {
  url: string;
  config: FaceDownloadConfig;
  fetchImpl: typeof fetch;
  signal: AbortSignal | undefined;
  timeoutPromise: Promise<"timeout">;
  state: TimeoutState;
}

interface HopOutcome {
  kind: "response" | "timeout" | "network";
  response?: Response;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_CONTENT_TYPES = new Set(["image/png", "image/jpeg"]);

function failed(reason: string): FaceDownloadResult {
  return { ok: false, reason };
}

function okDownload(input: { bytes: Uint8Array; mime: ImageMime }): FaceDownloadResult {
  return { ok: true, bytes: input.bytes, mime: input.mime };
}

function hostAllowed(input: { url: URL; allowedHosts: readonly string[] }): boolean {
  if (input.url.protocol !== "https:") return false;
  if (input.url.port.length > 0 && input.url.port !== "443") return false;
  if (input.url.username.length > 0) return false;
  if (input.url.password.length > 0) return false;
  const host = input.url.hostname.toLowerCase();
  return input.allowedHosts.some((allowed) => allowed.toLowerCase() === host);
}

function headerOf(input: { response: Response; name: string }): string | undefined {
  const headers = input.response.headers;
  if (!headers) return undefined;
  if (typeof headers.get !== "function") return undefined;
  const value = headers.get(input.name);
  return typeof value === "string" ? value : undefined;
}

function contentTypeOf(input: { response: Response }): string | undefined {
  const raw = headerOf({ response: input.response, name: "content-type" });
  if (typeof raw !== "string") return undefined;
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return base.length > 0 ? base : undefined;
}

function lengthExceeded(input: { response: Response; maxBytes: number }): boolean {
  const raw = headerOf({ response: input.response, name: "content-length" });
  if (raw === undefined) return false;
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) return false;
  return numeric > input.maxBytes;
}

function concatChunks(input: { chunks: Uint8Array[]; total: number }): Uint8Array {
  const out = new Uint8Array(input.total);
  let offset = 0;
  for (const chunk of input.chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function cancelReader(input: { reader: { cancel(): Promise<void> } }): Promise<void> {
  try {
    await input.reader.cancel();
  } catch {
    /* best-effort cancel */
  }
}

interface BodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
  releaseLock?: () => void;
}

async function readStream(input: { reader: BodyReader; maxBytes: number }): Promise<Uint8Array | "too-large"> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await input.reader.read();
      if (part.done) return concatChunks({ chunks, total });
      if (!part.value) continue;
      total += part.value.length;
      if (total > input.maxBytes) {
        await cancelReader({ reader: input.reader });
        return "too-large";
      }
      chunks.push(part.value);
    }
  } finally {
    input.reader.releaseLock?.();
  }
}

async function readArrayBuffer(input: { response: Response; maxBytes: number }): Promise<Uint8Array | "too-large"> {
  const buffer = new Uint8Array(await input.response.arrayBuffer());
  return buffer.length > input.maxBytes ? "too-large" : buffer;
}

async function readBoundedBody(input: { response: Response; maxBytes: number }): Promise<Uint8Array | "too-large"> {
  const body = input.response.body as { getReader?: () => BodyReader } | null | undefined;
  if (!body) return readArrayBuffer(input);
  if (typeof body.getReader !== "function") return readArrayBuffer(input);
  return readStream({ reader: body.getReader(), maxBytes: input.maxBytes });
}

function validateDownloaded(input: {
  body: Uint8Array;
  contentType: string;
  config: FaceDownloadConfig;
}): FaceDownloadResult {
  const checked = validateImageBytes({
    bytes: input.body,
    maxBytes: input.config.maxBytes,
    maxDimension: input.config.maxDimension,
  });
  if (!checked.ok) return failed(checked.reason);
  if (checked.mime !== input.contentType) return failed("mime-mismatch");
  return okDownload({ bytes: input.body, mime: checked.mime });
}

async function readResponse(input: {
  response: Response;
  config: FaceDownloadConfig;
  timeoutPromise: Promise<"timeout">;
  state: TimeoutState;
}): Promise<FaceDownloadResult> {
  if (input.response.status !== 200) return failed(`http-${input.response.status}`);
  const contentType = contentTypeOf({ response: input.response });
  if (contentType === undefined) return failed("content-type");
  if (!ALLOWED_CONTENT_TYPES.has(contentType)) return failed("content-type");
  if (lengthExceeded({ response: input.response, maxBytes: input.config.maxBytes })) return failed("too-large");
  const body = await Promise.race([readBoundedBody({ response: input.response, maxBytes: input.config.maxBytes }), input.timeoutPromise]);
  if (body === "timeout") return failed("timeout");
  if (input.state.timedOut) return failed("timeout");
  if (body === "too-large") return failed("too-large");
  return validateDownloaded({ body, contentType, config: input.config });
}

function nextRedirect(input: {
  response: Response;
  current: URL;
  config: FaceDownloadConfig;
  hop: number;
}): { ok: true; next: URL } | { ok: false; reason: string } {
  const location = headerOf({ response: input.response, name: "location" });
  if (!location) return { ok: false, reason: "redirect-missing-location" };
  let next: URL;
  try {
    next = new URL(location, input.current);
  } catch {
    return { ok: false, reason: "redirect-invalid" };
  }
  if (!hostAllowed({ url: next, allowedHosts: input.config.allowedHosts })) {
    return { ok: false, reason: "redirect-host-not-allowed" };
  }
  if (input.hop >= input.config.maxRedirects) return { ok: false, reason: "too-many-redirects" };
  return { ok: true, next };
}

function isRedirectStatus(status: number): boolean {
  return REDIRECT_STATUSES.has(status);
}

async function performHop(input: {
  fetchImpl: typeof fetch;
  url: string;
  signal: AbortSignal | undefined;
  timeoutPromise: Promise<"timeout">;
  config: FaceDownloadConfig;
}): Promise<HopOutcome> {
  const request = input.fetchImpl(input.url, {
    method: "GET",
    redirect: "manual",
    headers: { accept: "image/png, image/jpeg" },
    ...(input.signal ? { signal: input.signal } : {}),
  });
  try {
    const raced = await Promise.race([Promise.resolve(request), input.timeoutPromise]);
    if (raced === "timeout") return { kind: "timeout" };
    return { kind: "response", response: raced as Response };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    input.config.log("qq-face image download failed", sanitizeSummary({ text: message, limit: 120 }));
    return { kind: "network" };
  }
}

async function runDownload(input: DownloadRun): Promise<FaceDownloadResult> {
  let current = new URL(input.url);
  if (!hostAllowed({ url: current, allowedHosts: input.config.allowedHosts })) return failed("host-not-allowed");
  for (let hop = 0; hop <= input.config.maxRedirects; hop += 1) {
    const outcome = await performHop({
      fetchImpl: input.fetchImpl,
      url: current.toString(),
      signal: input.signal,
      timeoutPromise: input.timeoutPromise,
      config: input.config,
    });
    if (outcome.kind === "timeout") return failed("timeout");
    if (outcome.kind === "network") return failed("network-error");
    if (input.state.timedOut) return failed("timeout");
    const response = outcome.response!;
    if (!isRedirectStatus(response.status)) {
      return readResponse({ response, config: input.config, timeoutPromise: input.timeoutPromise, state: input.state });
    }
    const redirect = nextRedirect({ response, current, config: input.config, hop });
    if (!redirect.ok) return failed(redirect.reason);
    current = redirect.next;
  }
  return failed("too-many-redirects");
}

/** Download and validate a face image under the configured security bounds. */
export async function downloadFaceImage(input: {
  url: string;
  config: FaceDownloadConfig;
  session: FaceDownloadSession;
}): Promise<FaceDownloadResult> {
  const fetchImpl = input.config.fetchImpl;
  if (!fetchImpl) return failed("no-fetch");
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  if (controller) input.session.controllers.add(controller);
  const state: TimeoutState = { timedOut: false, handle: undefined, armed: false };
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    state.handle = input.config.timers.setTimeout(() => {
      state.timedOut = true;
      controller?.abort();
      resolve("timeout");
    }, input.config.timeoutMs);
    state.armed = true;
    input.session.timers.add(state.handle);
  });
  try {
    return await runDownload({
      url: input.url,
      config: input.config,
      fetchImpl,
      signal: controller?.signal,
      timeoutPromise,
      state,
    });
  } finally {
    if (controller) input.session.controllers.delete(controller);
    if (state.armed) input.session.clearTimer(state.handle);
  }
}
