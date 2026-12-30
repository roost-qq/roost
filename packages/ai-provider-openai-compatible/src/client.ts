// SPDX-License-Identifier: MPL-2.0
/**
 * OpenAI-compatible `/chat/completions` client: non-streaming and streaming
 * calls with timeouts, classified retries, readable errors and redaction.
 */
import type { AiChatService, ChatRequest, ChatResponse } from "@roost/sdk";
import { normalizeConfig, type OpenAiCompatibleConfig } from "./config.js";
import { ERROR_PREFIX, OpenAiCompatibleError } from "./errors.js";
import { attemptChat, attemptStream, createRuntime, runWithRetry } from "./execute.js";
import { prepareRequest } from "./request.js";
import type { ProviderRuntime } from "./transport.js";

export class OpenAiCompatibleClient implements AiChatService {
  private readonly runtime: ProviderRuntime;

  constructor(config: OpenAiCompatibleConfig) {
    this.runtime = createRuntime(normalizeConfig(config));
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.assertNotDisposed();
    const prepared = prepareRequest({ config: this.runtime.config, request, stream: false });
    return runWithRetry(this.runtime, () => attemptChat(this.runtime, prepared, request.signal), request.signal);
  }

  async chatStream(request: ChatRequest, onDelta: (delta: string) => void): Promise<ChatResponse> {
    this.assertNotDisposed();
    if (typeof onDelta !== "function") {
      throw new OpenAiCompatibleError(`${ERROR_PREFIX}: invalid request: onDelta must be a function`, {
        code: "config",
        retryable: false,
      });
    }
    const prepared = prepareRequest({ config: this.runtime.config, request, stream: true });
    return runWithRetry(
      this.runtime,
      (state) =>
        attemptStream({
          runtime: this.runtime,
          prepared,
          callerSignal: request.signal,
          onDelta,
          state,
        }),
      request.signal,
    );
  }

  /** Abort in-flight requests and reject subsequent calls; safe to call repeatedly. */
  dispose(): void {
    this.runtime.dispose();
  }

  private assertNotDisposed(): void {
    if (!this.runtime.isDisposed()) return;
    throw new OpenAiCompatibleError(`${ERROR_PREFIX}: request aborted: provider disposed`, {
      code: "aborted",
      retryable: false,
    });
  }
}

export function createOpenAiCompatibleService(config: OpenAiCompatibleConfig): OpenAiCompatibleClient {
  return new OpenAiCompatibleClient(config);
}
