// SPDX-License-Identifier: MPL-2.0
/**
 * Streaming SSE consumption and event handling for chat completions.
 */
import type { ChatResponse, ChatUsage } from "@roost/sdk";
import {
  ERROR_PREFIX,
  OpenAiCompatibleError,
  isRecord,
  parseError,
  sanitizeCause,
  summarizeErrorValueForStream,
} from "./errors.js";
import { mapUsage } from "./response.js";
import { SseParser } from "./sse.js";
import { AbortSentinel, raceWithAbort, startText, type AbortHandle, type ProviderRuntime } from "./transport.js";

const CANCEL_TIMEOUT_MS = 20;

export interface StreamState {
  content: string;
  finishReason?: string;
  model?: string;
  usage?: ChatUsage;
  done: boolean;
}

interface StreamEventContext {
  state: StreamState;
  onDelta: (delta: string) => void;
  summarize: (text: string) => string;
  handle: AbortHandle;
}

export interface ConsumeStreamOptions {
  response: Response;
  runtime: ProviderRuntime;
  handle: AbortHandle;
  onDelta: (delta: string) => void;
  resetTimer: () => void;
}

interface ReadLoop {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  decoder: TextDecoder;
  parser: SseParser;
  options: ConsumeStreamOptions;
  ctx: StreamEventContext;
}

function parseStreamChunk(trimmed: string, summarize: (text: string) => string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw parseError(`invalid JSON in stream event: ${summarize(trimmed)}`);
  }
  return isRecord(parsed) ? parsed : {};
}

function throwIfStreamError(parsed: Record<string, unknown>, summarize: (text: string) => string): void {
  if (parsed.error === undefined) return;
  const detail = summarize(summarizeErrorValueForStream(parsed.error));
  throw parseError(`stream error: ${detail}`);
}

function updateModel(parsed: Record<string, unknown>, state: StreamState): void {
  if (typeof parsed.model !== "string") return;
  if (parsed.model.length === 0) return;
  state.model = parsed.model;
}

function updateUsage(parsed: Record<string, unknown>, state: StreamState): void {
  if (!isRecord(parsed.usage)) return;
  state.usage = mapUsage(parsed.usage);
}

function updateFinishReason(choice: Record<string, unknown>, state: StreamState): void {
  if (typeof choice.finish_reason !== "string") return;
  if (choice.finish_reason.length === 0) return;
  state.finishReason = choice.finish_reason;
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function throwIfStreamAborted(ctx: StreamEventContext): void {
  const kind = ctx.handle.getKind();
  if (kind !== undefined) throw new AbortSentinel(kind);
}

function invokeDelta(ctx: StreamEventContext, content: string): void {
  try {
    ctx.onDelta(content);
  } catch (error) {
    const detail = ctx.summarize(errorDetail(error));
    throw new OpenAiCompatibleError(`${ERROR_PREFIX}: onDelta callback failed: ${detail}`, {
      code: "aborted",
      retryable: false,
      cause: sanitizeCause(error, ctx.summarize),
    });
  }
}

function applyDelta(choice: Record<string, unknown>, ctx: StreamEventContext): void {
  throwIfStreamAborted(ctx);
  if (!isRecord(choice.delta)) return;
  const content = choice.delta.content;
  if (typeof content !== "string") return;
  if (content.length === 0) return;
  ctx.state.content += content;
  invokeDelta(ctx, content);
  throwIfStreamAborted(ctx);
}

function applyChoice(parsed: Record<string, unknown>, ctx: StreamEventContext): void {
  if (!Array.isArray(parsed.choices)) return;
  const first = parsed.choices[0];
  if (!isRecord(first)) return;
  updateFinishReason(first, ctx.state);
  applyDelta(first, ctx);
}

function handleStreamEvent(data: string, ctx: StreamEventContext): void {
  throwIfStreamAborted(ctx);
  if (ctx.state.done) return;
  const trimmed = data.trim();
  if (trimmed.length === 0) return;
  if (trimmed === "[DONE]") {
    ctx.state.done = true;
    return;
  }
  const parsed = parseStreamChunk(trimmed, ctx.summarize);
  throwIfStreamError(parsed, ctx.summarize);
  updateModel(parsed, ctx.state);
  updateUsage(parsed, ctx.state);
  applyChoice(parsed, ctx);
}

function buildStreamResponse(state: StreamState): ChatResponse {
  const response: ChatResponse = { content: state.content };
  if (state.finishReason !== undefined) response.finishReason = state.finishReason;
  if (state.model !== undefined) response.model = state.model;
  if (state.usage !== undefined) response.usage = state.usage;
  return response;
}

function feedDecoded(chunk: Uint8Array | undefined, decoder: TextDecoder, parser: SseParser): void {
  const text = chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
  if (text.length > 0) parser.feed(text);
}

function handleChunk(
  value: Uint8Array | undefined,
  decoder: TextDecoder,
  parser: SseParser,
  resetTimer: () => void,
): void {
  resetTimer();
  if (value === undefined) return;
  if (value.byteLength === 0) return;
  feedDecoded(value, decoder, parser);
}

function finishParser(decoder: TextDecoder, parser: SseParser): void {
  feedDecoded(undefined, decoder, parser);
  parser.end();
}

async function cancelReaderBounded(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  let pending: Promise<void>;
  try {
    pending = Promise.resolve(reader.cancel()).catch(() => {});
  } catch {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, CANCEL_TIMEOUT_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  try {
    await Promise.race([pending, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readStream(loop: ReadLoop): Promise<void> {
  const signal = loop.options.handle.controller.signal;
  const getKind = loop.options.handle.getKind;
  let finished = false;
  while (!finished && !loop.ctx.state.done) {
    throwIfStreamAborted(loop.ctx);
    const read = await raceWithAbort(loop.reader.read(), signal, getKind);
    finished = read.done;
    if (!finished) handleChunk(read.value, loop.decoder, loop.parser, loop.options.resetTimer);
  }
  if (loop.ctx.state.done) {
    await cancelReaderBounded(loop.reader);
    return;
  }
  if (finished) finishParser(loop.decoder, loop.parser);
}

async function cleanupStream(error: unknown, reader: ReadableStreamDefaultReader<Uint8Array>, abort: () => void): Promise<void> {
  if (error instanceof OpenAiCompatibleError) abort();
  await cancelReaderBounded(reader);
}

async function consumeTextBody(
  options: ConsumeStreamOptions,
  parser: SseParser,
  ctx: StreamEventContext,
): Promise<ChatResponse> {
  const signal = options.handle.controller.signal;
  const text = await raceWithAbort(startText(options.response), signal, options.handle.getKind);
  parser.feed(text);
  parser.end();
  return buildStreamResponse(ctx.state);
}

export async function consumeStream(options: ConsumeStreamOptions): Promise<ChatResponse> {
  const ctx: StreamEventContext = {
    state: { content: "", done: false },
    onDelta: options.onDelta,
    summarize: options.runtime.summarize,
    handle: options.handle,
  };
  const parser = new SseParser((data) => handleStreamEvent(data, ctx));
  const body = options.response.body;
  if (!body) return consumeTextBody(options, parser, ctx);
  const loop: ReadLoop = { reader: body.getReader(), decoder: new TextDecoder(), parser, options, ctx };
  try {
    await readStream(loop);
    return buildStreamResponse(ctx.state);
  } catch (error) {
    await cleanupStream(error, loop.reader, () => options.handle.controller.abort());
    throw error;
  }
}
