// SPDX-License-Identifier: MPL-2.0
/**
 * Abort handling, fetch transport helpers and HTTP error construction.
 */
import type { ResolvedOpenAiCompatibleConfig } from "./config.js";
import {
  ERROR_PREFIX,
  OpenAiCompatibleError,
  extractErrorSummary,
  isRetryableStatus,
  parseRetryAfterMs,
  sanitizeCause,
} from "./errors.js";
import type { PreparedRequest } from "./request.js";

export type AbortKind = "caller" | "timeout" | "dispose";

export interface AbortHandle {
  controller: AbortController;
  abort: (kind: AbortKind) => void;
  getKind: () => AbortKind | undefined;
  cleanup: () => void;
}

export interface IdleTimer {
  reset: () => void;
  clear: () => void;
}

export interface ProviderRuntime {
  readonly config: ResolvedOpenAiCompatibleConfig;
  readonly secrets: readonly string[];
  readonly activeAborts: Set<(kind: AbortKind) => void>;
  isDisposed(): boolean;
  summarize(text: string): string;
  dispose(): void;
}

export class AbortSentinel extends Error {
  readonly kind: AbortKind;

  constructor(kind: AbortKind) {
    super(`aborted:${kind}`);
    this.kind = kind;
  }
}

const retryAfterHints = new WeakMap<object, number>();

export function getRetryAfterHint(error: OpenAiCompatibleError): number | undefined {
  return retryAfterHints.get(error);
}

export function abortError(
  config: ResolvedOpenAiCompatibleConfig,
  kind: AbortKind,
  context: "request" | "stream",
): OpenAiCompatibleError {
  if (kind === "timeout") {
    const label = context === "stream" ? "stream idle timeout" : "request timed out";
    return new OpenAiCompatibleError(`${ERROR_PREFIX}: ${label} after ${config.timeoutMs}ms`, {
      code: "timeout",
      retryable: true,
    });
  }
  const detail = kind === "dispose" ? "request aborted: provider disposed" : "request aborted by caller";
  return new OpenAiCompatibleError(`${ERROR_PREFIX}: ${detail}`, { code: "aborted", retryable: false });
}

function watchCaller(signal: AbortSignal | undefined, abort: (kind: AbortKind) => void): () => void {
  if (!signal) return () => {};
  const onAbort = () => abort("caller");
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

export function createAbortHandle(runtime: ProviderRuntime, callerSignal?: AbortSignal): AbortHandle {
  const controller = new AbortController();
  let kind: AbortKind | undefined;
  const abort = (next: AbortKind) => {
    if (kind !== undefined) return;
    kind = next;
    controller.abort();
  };
  runtime.activeAborts.add(abort);
  const detachCaller = watchCaller(callerSignal, abort);
  const cleanup = () => {
    detachCaller();
    runtime.activeAborts.delete(abort);
  };
  return { controller, abort, getKind: () => kind, cleanup };
}

export function createIdleTimer(runtime: ProviderRuntime, handle: AbortHandle): IdleTimer {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
  };
  const reset = () => {
    clear();
    timer = setTimeout(() => handle.abort("timeout"), runtime.config.timeoutMs);
  };
  reset();
  return { reset, clear };
}

export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  getKind: () => AbortKind | undefined,
): Promise<T> {
  if (signal.aborted) return Promise.reject(new AbortSentinel(getKind() ?? "caller"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new AbortSentinel(getKind() ?? "caller"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
    if (signal.aborted) onAbort();
  });
}

export function startFetch(runtime: ProviderRuntime, prepared: PreparedRequest, signal: AbortSignal): Promise<Response> {
  const fetchImpl = runtime.config.fetchImpl;
  const promise = Promise.resolve().then(() =>
    fetchImpl(prepared.url, { method: "POST", headers: prepared.headers, body: prepared.body, signal }),
  );
  promise.catch(() => {});
  return promise;
}

export function startText(response: Response): Promise<string> {
  const promise = response.text();
  promise.catch(() => {});
  return promise;
}

export async function readErrorBody(
  response: Response,
  signal: AbortSignal,
  getKind: () => AbortKind | undefined,
): Promise<string> {
  try {
    return await raceWithAbort(startText(response), signal, getKind);
  } catch (error) {
    if (getKind() !== undefined) throw error;
    if (error instanceof AbortSentinel) throw error;
    return "";
  }
}

export function httpError(runtime: ProviderRuntime, response: Response, text: string): OpenAiCompatibleError {
  const status = response.status;
  const suffix = response.statusText.length > 0 ? ` ${runtime.summarize(response.statusText)}` : "";
  const summary = runtime.summarize(extractErrorSummary(text));
  const error = new OpenAiCompatibleError(`${ERROR_PREFIX}: HTTP ${status}${suffix}: ${summary}`, {
    code: "http",
    status,
    retryable: isRetryableStatus(status),
  });
  const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"), runtime.config.now);
  if (retryAfter !== undefined) retryAfterHints.set(error, retryAfter);
  return error;
}

export function mapAttemptError(
  runtime: ProviderRuntime,
  error: unknown,
  kind: AbortKind | undefined,
  context: "request" | "stream",
): OpenAiCompatibleError {
  if (kind !== undefined) return abortError(runtime.config, kind, context);
  if (error instanceof AbortSentinel) return abortError(runtime.config, error.kind, context);
  if (error instanceof OpenAiCompatibleError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new OpenAiCompatibleError(`${ERROR_PREFIX}: network error: ${runtime.summarize(detail)}`, {
    code: "network",
    retryable: true,
    cause: sanitizeCause(error, runtime.summarize),
  });
}
