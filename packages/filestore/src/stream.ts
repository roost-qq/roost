// SPDX-License-Identifier: MPL-2.0
/**
 * Bounded streaming helpers (ADR-0006 §6, R-010 §10). Generator-backed streams
 * guarantee `finally` cleanup (bounded reader cancel + release) on every exit path.
 */
import { FileStoreError, FILE_ERROR_CODES } from "@roost/sdk";
import { Sha256 } from "./sha256.js";
export const CANCEL_TIMEOUT_MS = 200;
const MAX_PREFIX_CHUNKS = 64;
const SNIFF_TARGET_BYTES = 64;
const MAX_EMPTY_PULLS = 16;
export async function cancelReaderBounded(reader: ReadableStreamDefaultReader<Uint8Array>, reason?: unknown, timeoutMs = CANCEL_TIMEOUT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([Promise.resolve(reader.cancel(reason)).then(() => undefined).catch(() => undefined), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
export const releaseReader = (reader: ReadableStreamDefaultReader<Uint8Array>): void => {
  try { reader.releaseLock(); } catch { /* lock already released */ }
};
export const abortedError = (): FileStoreError => new FileStoreError(FILE_ERROR_CODES.ABORTED, "filestore: operation aborted");
export const closedError = (): FileStoreError => new FileStoreError(FILE_ERROR_CODES.STORE_CLOSED, "filestore: store is closed");
export const integrityError = (m: string): FileStoreError => new FileStoreError(FILE_ERROR_CODES.INTEGRITY_ERROR, m);
export function combineSignals(signals: readonly (AbortSignal | undefined)[]): { signal?: AbortSignal; cleanup: () => void } {
  const active = signals.filter((item): item is AbortSignal => item !== undefined);
  if (active.length <= 1) return { signal: active[0], cleanup: () => undefined };
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  const link = (sig: AbortSignal) => { if (sig.aborted) controller.abort(); else sig.addEventListener("abort", onAbort, { once: true }); };
  active.forEach(link);
  return { signal: controller.signal, cleanup: () => { active.forEach((sig) => sig.removeEventListener("abort", onAbort)); } };
}
export const bytesToStream = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } }, { highWaterMark: 0 });
const assertChunk = (value: unknown): Uint8Array => {
  if (!(value instanceof Uint8Array)) throw integrityError("filestore: stream yielded non-Uint8Array chunk");
  return value;
};
function onSignalAbort(reader: ReadableStreamDefaultReader<Uint8Array>, reject: (e: Error) => void): void {
  reject(abortedError());
  void reader.cancel().catch(() => undefined);
}
/** Races `reader.read()` against an AbortSignal so never-resolving sources cannot hang operations. */
export async function readWithAbort(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted) { void reader.cancel().catch(() => undefined); throw abortedError(); }
  if (!signal) return reader.read();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_r, reject) => {
    onAbort = () => onSignalAbort(reader, reject);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([reader.read(), aborted]); }
  finally { signal.removeEventListener("abort", onAbort); }
}
interface PumpState { closed: boolean }
async function pullGenerator<T>(state: PumpState, gen: AsyncGenerator<T, void, unknown>, controller: ReadableStreamDefaultController<T>, onSettled?: () => void): Promise<void> {
  try {
    const { done, value } = await gen.next();
    if (done) { state.closed = true; onSettled?.(); controller.close(); return; }
    controller.enqueue(value);
  } catch (error) {
    state.closed = true;
    try { await gen.return(undefined); } catch { /* keep original error */ }
    onSettled?.();
    controller.error(error);
  }
}
/** Adapts an async generator to a Web ReadableStream; teardown always awaits `finally`. */
export function streamFromAsyncGenerator<T>(generator: AsyncGenerator<T, void, unknown>, onSettled?: () => void): ReadableStream<T> {
  const state: PumpState = { closed: false };
  return new ReadableStream<T>(
    {
      async pull(controller) {
        if (!state.closed) await pullGenerator(state, generator, controller, onSettled);
      },
      async cancel(reason) {
        if (state.closed) return;
        state.closed = true;
        try { await generator.return(reason as void); } catch { /* ignore teardown error */ }
        onSettled?.();
      },
    },
    { highWaterMark: 0 },
  );
}
function isPrefixComplete(collected: number, chunkCount: number): boolean {
  return collected >= SNIFF_TARGET_BYTES || chunkCount >= MAX_PREFIX_CHUNKS;
}
async function collectPrefixChunks(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal | undefined): Promise<{ chunks: Uint8Array[]; collected: number }> {
  const chunks: Uint8Array[] = [];
  let collected = 0;
  while (!isPrefixComplete(collected, chunks.length)) {
    if (signal?.aborted) throw abortedError();
    const { done, value } = await readWithAbort(reader, signal);
    if (done) break;
    const chunk = assertChunk(value);
    if (chunk.byteLength > 0) { chunks.push(chunk); collected += chunk.byteLength; }
  }
  return { chunks, collected };
}
function copyPrefix(chunks: readonly Uint8Array[], byteLength: number): Uint8Array {
  const prefix = new Uint8Array(Math.min(byteLength, SNIFF_TARGET_BYTES));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= prefix.byteLength) break;
    const take = Math.min(chunk.byteLength, prefix.byteLength - offset);
    prefix.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return prefix;
}
async function* readRemainingChunks(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  for (;;) {
    if (signal?.aborted) throw abortedError();
    const { done, value } = await readWithAbort(reader, signal);
    if (done) return;
    yield assertChunk(value);
  }
}
/** Peeks at most 64 bytes (bounded chunk count) for MIME sniffing and replays them losslessly. */
export async function peekPrefix(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<{ prefix: Uint8Array; stream: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader();
  let snapshot: { chunks: Uint8Array[]; collected: number };
  try { snapshot = await collectPrefixChunks(reader, signal); }
  catch (error) { await cancelReaderBounded(reader, error); releaseReader(reader); throw error; }
  async function* replayGen(): AsyncGenerator<Uint8Array> {
    try {
      yield* snapshot.chunks;
      yield* readRemainingChunks(reader, signal);
    } finally {
      await cancelReaderBounded(reader);
      releaseReader(reader);
    }
  }
  return { prefix: copyPrefix(snapshot.chunks, snapshot.collected), stream: streamFromAsyncGenerator(replayGen()) };
}
interface VerifyStreamInput {
  expectedSize: number; expectedSha256: string; signal?: AbortSignal; isClosed?: () => boolean; onCorrupt: (expected: string, actual: string) => void;
}
interface VerifyRunContext { input: VerifyStreamInput; hasher: Sha256; seen: number; emptyPulls: number }
const isStreamTailOk = (ctx: VerifyRunContext, actual: string): boolean =>
  ctx.seen === ctx.input.expectedSize && actual === ctx.input.expectedSha256;
function verifyCorrupt(ctx: VerifyRunContext, input: { expectedSha256: string; onCorrupt: (e: string, a: string) => void }, actual: string): FileStoreError {
  try { input.onCorrupt(input.expectedSha256, actual); } catch { /* quarantine must not mask error */ }
  return integrityError("filestore: blob integrity verification failed");
}
const isLoopStopped = (input: VerifyRunContext["input"]): boolean => Boolean(input.isClosed?.()) || Boolean(input.signal?.aborted);
function verifyEofChunk(ctx: VerifyRunContext): void {
  const actual = ctx.hasher.digestHex();
  if (!isStreamTailOk(ctx, actual)) throw verifyCorrupt(ctx, ctx.input, actual);
}
function acceptVerifiedChunk(ctx: VerifyRunContext, value: unknown): Uint8Array {
  const chunk = assertChunk(value);
  ctx.emptyPulls = chunk.byteLength === 0 ? ctx.emptyPulls + 1 : 0;
  if (ctx.emptyPulls > MAX_EMPTY_PULLS) throw verifyCorrupt(ctx, ctx.input, "stall");
  if (ctx.seen + chunk.byteLength > ctx.input.expectedSize) throw verifyCorrupt(ctx, ctx.input, "overflow");
  ctx.seen += chunk.byteLength;
  ctx.hasher.update(chunk);
  return chunk;
}
async function readVerifyStep(reader: ReadableStreamDefaultReader<Uint8Array>, input: VerifyStreamInput): Promise<ReadableStreamReadResult<Uint8Array>> {
  const result = await readWithAbort(reader, input.signal);
  if (input.signal?.aborted) throw abortedError();
  return result;
}
async function* verifyChunkLoop(reader: ReadableStreamDefaultReader<Uint8Array>, ctx: VerifyRunContext): AsyncGenerator<Uint8Array> {
  for (;;) {
    if (isLoopStopped(ctx.input)) throw ctx.input.signal?.aborted ? abortedError() : closedError();
    const { done, value } = await readVerifyStep(reader, ctx.input);
    if (done) { verifyEofChunk(ctx); return; }
    const chunk = acceptVerifiedChunk(ctx, value);
    if (chunk.byteLength > 0) yield chunk;
  }
}
type VerifyWrapInput = VerifyStreamInput & { stream: ReadableStream<Uint8Array>; onSettled?: () => void; onRegisterCancel?: (cancel: () => Promise<void>) => () => void };
/** Verifies a payload stream hash/size; cancels inner stream and runs `onCorrupt` before failing. */
export function wrapVerifyingStream(input: VerifyWrapInput): ReadableStream<Uint8Array> {
  const reader = input.stream.getReader();
  const unregister = input.onRegisterCancel?.(() => cancelReaderBounded(reader)) ?? (() => undefined);
  const ctx: VerifyRunContext = { input, hasher: new Sha256(), seen: 0, emptyPulls: 0 };
  async function* run(): AsyncGenerator<Uint8Array> {
    try {
      yield* verifyChunkLoop(reader, ctx);
    } catch (error) {
      throw error instanceof FileStoreError ? error : integrityError("filestore: blob stream read failed");
    } finally {
      await cancelReaderBounded(reader);
      releaseReader(reader);
      unregister();
    }
  }
  return streamFromAsyncGenerator(run(), input.onSettled);
}
