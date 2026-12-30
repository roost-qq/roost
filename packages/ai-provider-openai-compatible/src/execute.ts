// SPDX-License-Identifier: MPL-2.0
/**
 * Attempt execution and classified retry loop.
 */
import type { ChatResponse } from "@roost/sdk";
import type { ResolvedOpenAiCompatibleConfig } from "./config.js";
import { ERROR_PREFIX, OpenAiCompatibleError, redactText, truncateSummary } from "./errors.js";
import type { PreparedRequest } from "./request.js";
import { parseChatResponse } from "./response.js";
import { consumeStream } from "./stream.js";
import {
  AbortSentinel,
  abortError,
  createAbortHandle,
  createIdleTimer,
  getRetryAfterHint,
  httpError,
  mapAttemptError,
  raceWithAbort,
  readErrorBody,
  startFetch,
  startText,
  type AbortHandle,
  type AbortKind,
  type ProviderRuntime,
} from "./transport.js";

export interface AttemptState {
  started: boolean;
}

export interface StreamAttemptOptions {
  runtime: ProviderRuntime;
  prepared: PreparedRequest;
  callerSignal?: AbortSignal;
  onDelta: (delta: string) => void;
  state: AttemptState;
}

interface RetryLimits {
  base: number;
  max: number;
}

interface RetryStatus {
  attempt: number;
  maxRetries: number;
  disposed: boolean;
}

function abortAll(activeAborts: Set<(kind: AbortKind) => void>): void {
  for (const abort of [...activeAborts]) {
    try {
      abort("dispose");
    } catch {
      /* disposal must not throw */
    }
  }
  activeAborts.clear();
}

export function createRuntime(config: ResolvedOpenAiCompatibleConfig): ProviderRuntime {
  const secrets = [config.apiKey];
  let disposed = false;
  const runtime: ProviderRuntime = {
    config,
    secrets,
    activeAborts: new Set(),
    isDisposed: () => disposed,
    summarize: (text) => truncateSummary(redactText(text, secrets)),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      abortAll(runtime.activeAborts);
    },
  };
  return runtime;
}

function shouldRetry(error: OpenAiCompatibleError, state: AttemptState, status: RetryStatus): boolean {
  if (state.started) return false;
  if (!error.retryable) return false;
  if (status.disposed) return false;
  return status.attempt < status.maxRetries;
}

function computeDelay(error: OpenAiCompatibleError, attempt: number, limits: RetryLimits): number {
  const hint = getRetryAfterHint(error);
  if (hint !== undefined) return Math.min(limits.max, Math.max(0, hint));
  return Math.min(limits.max, limits.base * 2 ** attempt);
}

function finalizeError(error: OpenAiCompatibleError, attempts: number): OpenAiCompatibleError {
  const message = attempts > 1 ? `${error.message} (after ${attempts} attempts)` : error.message;
  return new OpenAiCompatibleError(message, {
    code: error.code,
    status: error.status,
    retryable: error.retryable,
    attempts,
    cause: error,
  });
}

function toError(runtime: ProviderRuntime, error: unknown): OpenAiCompatibleError {
  if (error instanceof OpenAiCompatibleError) return error;
  if (error instanceof AbortSentinel) return abortError(runtime.config, error.kind, "request");
  const detail = error instanceof Error ? error.message : String(error);
  return new OpenAiCompatibleError(`${ERROR_PREFIX}: network error: ${runtime.summarize(detail)}`, {
    code: "network",
    retryable: false,
    cause: error,
  });
}

export async function runWithRetry<T>(
  runtime: ProviderRuntime,
  run: (state: AttemptState) => Promise<T>,
): Promise<T> {
  const { maxRetries, retryBaseDelayMs, retryMaxDelayMs } = runtime.config;
  let attempt = 0;
  for (;;) {
    const state: AttemptState = { started: false };
    try {
      return await run(state);
    } catch (error) {
      const err = toError(runtime, error);
      const status: RetryStatus = { attempt, maxRetries, disposed: runtime.isDisposed() };
      if (!shouldRetry(err, state, status)) throw finalizeError(err, attempt + 1);
      const limits: RetryLimits = { base: retryBaseDelayMs, max: retryMaxDelayMs };
      await runtime.config.sleepImpl(computeDelay(err, attempt, limits));
      if (runtime.isDisposed()) {
        throw new OpenAiCompatibleError(`${ERROR_PREFIX}: request aborted: provider disposed`, {
          code: "aborted",
          retryable: false,
        });
      }
      attempt += 1;
    }
  }
}

function throwIfAborted(
  config: ResolvedOpenAiCompatibleConfig,
  signal: AbortSignal | undefined,
  context: "request" | "stream",
): void {
  if (signal?.aborted) throw abortError(config, "caller", context);
}

function fetchResponse(runtime: ProviderRuntime, prepared: PreparedRequest, handle: AbortHandle): Promise<Response> {
  const signal = handle.controller.signal;
  return raceWithAbort(startFetch(runtime, prepared, signal), signal, handle.getKind);
}

async function httpFailure(runtime: ProviderRuntime, response: Response, handle: AbortHandle): Promise<OpenAiCompatibleError> {
  const text = await readErrorBody(response, handle.controller.signal, handle.getKind);
  return httpError(runtime, response, text);
}

async function readChatResponse(
  runtime: ProviderRuntime,
  response: Response,
  handle: AbortHandle,
): Promise<ChatResponse> {
  if (!response.ok) throw await httpFailure(runtime, response, handle);
  const text = await raceWithAbort(startText(response), handle.controller.signal, handle.getKind);
  return parseChatResponse({ text, secrets: runtime.secrets });
}

export async function attemptChat(
  runtime: ProviderRuntime,
  prepared: PreparedRequest,
  callerSignal?: AbortSignal,
): Promise<ChatResponse> {
  const handle = createAbortHandle(runtime, callerSignal);
  const timer = setTimeout(() => handle.abort("timeout"), runtime.config.timeoutMs);
  try {
    throwIfAborted(runtime.config, callerSignal, "request");
    const response = await fetchResponse(runtime, prepared, handle);
    return await readChatResponse(runtime, response, handle);
  } catch (error) {
    throw mapAttemptError(runtime, error, handle.getKind(), "request");
  } finally {
    clearTimeout(timer);
    handle.cleanup();
  }
}

export async function attemptStream(options: StreamAttemptOptions): Promise<ChatResponse> {
  const { runtime, prepared, callerSignal, onDelta, state } = options;
  const handle = createAbortHandle(runtime, callerSignal);
  const timer = createIdleTimer(runtime, handle);
  try {
    throwIfAborted(runtime.config, callerSignal, "stream");
    const response = await fetchResponse(runtime, prepared, handle);
    if (!response.ok) throw await httpFailure(runtime, response, handle);
    state.started = true;
    return await consumeStream({ response, runtime, handle, onDelta, resetTimer: timer.reset });
  } catch (error) {
    throw mapAttemptError(runtime, error, handle.getKind(), "stream");
  } finally {
    timer.clear();
    handle.cleanup();
  }
}
