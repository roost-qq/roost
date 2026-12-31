// SPDX-License-Identifier: MPL-2.0
/**
 * Scripted `ai.chat@1` double: consumes `{ content?, error?, finishReason?, model?, streamChunks? }`
 * entries in order across chat/chatStream (shared queue). Never touches network.
 * Exhaustion throws by default (`exhausted: "empty"` opts into empty replies).
 */
import type { AiChatService, ChatRequest, ChatResponse } from "@roost/sdk";

export interface ScriptedAiScriptEntry {
  content?: string;
  error?: string | Error;
  finishReason?: string;
  model?: string;
  streamChunks?: string[];
}

export type ScriptedAiScript = ScriptedAiScriptEntry | readonly ScriptedAiScriptEntry[];

export interface ScriptedAiOptions {
  exhausted?: "throw" | "empty";
  now?: () => number;
  chunkSize?: number;
}

export interface ScriptedAiCall {
  kind: "chat" | "chatStream";
  request: ChatRequest;
  at: number;
}

export interface ScriptedAiChatService extends AiChatService {
  readonly calls: readonly ScriptedAiCall[];
}

type ExhaustedMode = "throw" | "empty";
interface NormalizedOptions { exhausted: ExhaustedMode; now: () => number; chunkSize?: number }
interface ScriptState { entries: ScriptedAiScriptEntry[]; cursor: number; exhausted: ExhaustedMode }
interface FieldRule { key: string; message: string; ok: (value: unknown) => boolean }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalScriptError(value: unknown): boolean {
  return value === undefined || typeof value === "string" || value instanceof Error;
}

function isStringValue(value: unknown): boolean {
  return typeof value === "string";
}

function isOptionalStringArray(value: unknown): boolean {
  if (!Array.isArray(value)) return value === undefined;
  return value.every(isStringValue);
}

const FIELD_RULES: readonly FieldRule[] = [
  { key: "content", message: "content must be a string", ok: isOptionalString },
  { key: "finishReason", message: "finishReason must be a string", ok: isOptionalString },
  { key: "model", message: "model must be a string", ok: isOptionalString },
  { key: "error", message: "error must be a string or Error", ok: isOptionalScriptError },
  { key: "streamChunks", message: "streamChunks must be an array of strings", ok: isOptionalStringArray },
];

const ENTRY_KEYS: ReadonlySet<string> = new Set(FIELD_RULES.map((rule) => rule.key));

function ensureEntryKey(key: string, label: string): void {
  if (!ENTRY_KEYS.has(key)) throw new Error(`${label} has unsupported field "${key}"`);
}

function checkFieldRule(entry: Record<string, unknown>, rule: FieldRule, label: string): void {
  if (!rule.ok(entry[rule.key])) throw new Error(`${label}.${rule.message}`);
}

function validateEntry(entry: unknown, index: number): ScriptedAiScriptEntry {
  const label = `scripted-ai: script[${index}]`;
  if (!isPlainRecord(entry)) throw new Error(`${label} must be a plain object`);
  for (const key of Object.keys(entry)) ensureEntryKey(key, label);
  for (const rule of FIELD_RULES) checkFieldRule(entry, rule, label);
  const copy = { ...entry } as ScriptedAiScriptEntry;
  if (copy.streamChunks !== undefined) copy.streamChunks = [...copy.streamChunks];
  return copy;
}

function normalizeScript(script: ScriptedAiScript): ScriptedAiScriptEntry[] {
  const list: readonly unknown[] = Array.isArray(script) ? script : [script];
  const out: ScriptedAiScriptEntry[] = [];
  for (let index = 0; index < list.length; index += 1) out.push(validateEntry(list[index], index));
  return out;
}

function normalizeExhausted(value: ExhaustedMode | undefined): ExhaustedMode {
  if (value === undefined || value === "throw") return "throw";
  if (value === "empty") return "empty";
  throw new Error('scripted-ai: options.exhausted must be "throw" or "empty"');
}

function normalizeChunkSize(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (Number.isInteger(value) && value >= 1) return value;
  throw new Error("scripted-ai: options.chunkSize must be a positive integer");
}

function normalizeNow(value: (() => number) | undefined): () => number {
  if (value === undefined) return () => 0;
  if (typeof value === "function") return value;
  throw new Error("scripted-ai: options.now must be a function");
}

function normalizeOptions(options: ScriptedAiOptions): NormalizedOptions {
  const chunkSize = normalizeChunkSize(options.chunkSize);
  const base = { exhausted: normalizeExhausted(options.exhausted), now: normalizeNow(options.now) };
  return chunkSize === undefined ? base : { ...base, chunkSize };
}

function makeAbortError(reason: unknown): Error {
  const error = new Error(typeof reason === "string" ? reason : "scripted-ai: request aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal === undefined || !signal.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw makeAbortError(signal.reason);
}

function throwEntryError(entry: ScriptedAiScriptEntry): void {
  if (entry.error === undefined) return;
  throw entry.error instanceof Error ? entry.error : new Error(entry.error);
}

function splitText(content: string, chunkSize: number | undefined): string[] {
  if (content.length === 0) return [];
  if (chunkSize === undefined) return [content];
  const out: string[] = [];
  for (let offset = 0; offset < content.length; offset += chunkSize) out.push(content.slice(offset, offset + chunkSize));
  return out;
}

function splitChunks(entry: ScriptedAiScriptEntry, chunkSize: number | undefined): string[] {
  if (entry.streamChunks !== undefined) return [...entry.streamChunks];
  return splitText(entry.content ?? "", chunkSize);
}

function earlyStreamError(entry: ScriptedAiScriptEntry): Error | undefined {
  if (entry.error === undefined || entry.streamChunks !== undefined) return undefined;
  return entry.error instanceof Error ? entry.error : new Error(entry.error);
}

function emitChunks(chunks: readonly string[], onDelta: (delta: string) => void, signal?: AbortSignal): void {
  for (const chunk of chunks) { throwIfAborted(signal); onDelta(chunk); }
}

function runStreamEntry(input: { entry: ScriptedAiScriptEntry; onDelta: (delta: string) => void; signal?: AbortSignal; chunkSize?: number }): string {
  const early = earlyStreamError(input.entry);
  if (early !== undefined) throw early;
  const chunks = splitChunks(input.entry, input.chunkSize);
  emitChunks(chunks, input.onDelta, input.signal);
  throwEntryError(input.entry);
  return chunks.join("");
}

function buildResponse(entry: ScriptedAiScriptEntry, fallback: string): ChatResponse {
  const response: ChatResponse = { content: entry.content ?? fallback, finishReason: entry.finishReason ?? "stop" };
  if (entry.model !== undefined) response.model = entry.model;
  return response;
}

function consumeNext(state: ScriptState): ScriptedAiScriptEntry | undefined {
  const entry = state.entries[state.cursor];
  state.cursor += 1;
  if (entry !== undefined) return entry;
  if (state.exhausted === "empty") return undefined;
  throw new Error(`scripted-ai: script exhausted (${state.entries.length} entries, request #${state.cursor})`);
}

export function createScriptedAiChat(script: ScriptedAiScript, options: ScriptedAiOptions = {}): ScriptedAiChatService {
  const opts = normalizeOptions(options);
  const state: ScriptState = { entries: normalizeScript(script), cursor: 0, exhausted: opts.exhausted };
  const calls: ScriptedAiCall[] = [];
  const emptyResponse = (): ChatResponse => ({ content: "", finishReason: "stop" });

  return {
    calls,
    async chat(request) {
      throwIfAborted(request.signal);
      calls.push({ kind: "chat", request, at: opts.now() });
      const entry = consumeNext(state);
      if (entry === undefined) return emptyResponse();
      throwEntryError(entry);
      return buildResponse(entry, entry.streamChunks?.join("") ?? "");
    },
    async chatStream(request, onDelta) {
      if (typeof onDelta !== "function") throw new Error("scripted-ai: onDelta must be a function");
      throwIfAborted(request.signal);
      calls.push({ kind: "chatStream", request, at: opts.now() });
      const entry = consumeNext(state);
      if (entry === undefined) return emptyResponse();
      const fallback = runStreamEntry({ entry, onDelta, signal: request.signal, chunkSize: opts.chunkSize });
      return buildResponse(entry, fallback);
    },
  };
}
