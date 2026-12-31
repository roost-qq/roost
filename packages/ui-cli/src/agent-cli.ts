// SPDX-License-Identifier: MPL-2.0
/**
 * `roost run` and `roost chat` command implementations backed by
 * `@roost/runtime`. Replies/listening go to stdout; logs and errors go to stderr.
 * Exit codes: 2 for usage/unknown command (in `@roost/cli`), 1 for config or
 * startup failure, 0 for graceful shutdown.
 */
import type { Message, ModuleDefinition } from "@roost/sdk";
import {
  createRoostRuntime,
  loadRuntimeConfig,
  type AdapterId,
  type CreateRoostRuntimeOptions,
  type ResolvedRuntimeConfig,
  type RoostRuntime,
  type RuntimeConfigOverrides,
} from "@roost/runtime";

export const MAX_CHAT_LINE_LENGTH = 16_384;
export const EXIT_COMMAND = "/exit";
export const LINE_LIMIT_ERROR_CODE = "ROOST-E-CLI-005";

export interface ChatStdinLike {
  on(event: string, listener: (chunk?: unknown) => void): unknown;
  off(event: string, listener: (chunk?: unknown) => void): unknown;
  setEncoding?(encoding: string): unknown;
  resume?(): unknown;
  pause?(): unknown;
}

export interface ChatLineSource {
  start(onLine: (line: string) => void, onEnd: () => void): void;
  close(): void;
}

export interface AgentCliOptions {
  json?: boolean;
  env?: Record<string, string | undefined>;
  overrides?: Partial<RuntimeConfigOverrides>;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: (line: string) => void;
  adapterModule?: CreateRoostRuntimeOptions["adapterModule"];
  adapterModules?: Partial<Record<AdapterId, ModuleDefinition<unknown>>>;
  adapterModuleConfigs?: Partial<Record<AdapterId, unknown>>;
  qqOptions?: CreateRoostRuntimeOptions["qqOptions"];
  readyTimeoutMs?: number;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  signal?: AbortSignal;
  wait?: boolean;
  handleSignals?: boolean;
  /** Pre-supplied input lines (skips process.stdin and process signal handlers). */
  lines?: readonly string[];
  stdin?: ChatStdinLike;
  source?: ChatLineSource;
}

interface IoWriters {
  writeOut: (text: string) => void;
  writeErr: (text: string) => void;
  writeError: (code: string, message: string, json: boolean) => void;
}

function makeWriters(options: AgentCliOptions): IoWriters {
  const writeOut = options.stdout ?? ((text: string) => { process.stdout.write(text); });
  const writeErr = options.stderr ?? ((text: string) => { process.stderr.write(text); });
  return {
    writeOut,
    writeErr,
    writeError: (code, message, json) => {
      writeErr(json ? `${JSON.stringify({ ok: false, error: { code, message } })}\n` : `${message}\n`);
    },
  };
}

function envSecrets(options: AgentCliOptions): string[] {
  const env = options.env ?? process.env;
  return [env.ROOST_AI_API_KEY, env.ROOST_QQ_CLIENT_SECRET].filter((v): v is string => typeof v === "string" && v.length > 0);
}

function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join("***");
  }
  return out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");
}

function reportFailure(error: unknown, options: AgentCliOptions, io: IoWriters): number {
  const record = error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof record?.code === "string" ? record.code : "ROOST-E-RUNTIME-003";
  const raw = typeof record?.message === "string" ? record.message : String(error);
  io.writeError(code, scrub(raw, envSecrets(options)), options.json === true);
  return 1;
}

function resolveLogger(options: AgentCliOptions): (line: string) => void {
  if (options.logger) return options.logger;
  const writeErr = options.stderr ?? ((text: string) => { process.stderr.write(text); });
  return (line: string) => writeErr(`${line}\n`);
}

function runtimeOptions(config: ResolvedRuntimeConfig, options: AgentCliOptions): CreateRoostRuntimeOptions {
  const out: CreateRoostRuntimeOptions = { config, logger: resolveLogger(options) };
  const optional: Array<[keyof CreateRoostRuntimeOptions, unknown]> = [
    ["fetchImpl", options.fetchImpl],
    ["sleepImpl", options.sleepImpl],
    ["now", options.now],
    ["adapterModule", options.adapterModule],
    ["adapterModules", options.adapterModules],
    ["adapterModuleConfigs", options.adapterModuleConfigs],
    ["qqOptions", options.qqOptions],
    ["readyTimeoutMs", options.readyTimeoutMs],
  ];
  for (const [key, value] of optional) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

function waitForSignals(signal?: AbortSignal, enabled = true): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    };
    const cleanup = (): void => {
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      signal?.removeEventListener("abort", finish);
    };
    if (signal?.aborted) {
      finish();
      return;
    }
    if (enabled) {
      process.on("SIGINT", finish);
      process.on("SIGTERM", finish);
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export async function runRunCommand(options: AgentCliOptions = {}): Promise<number> {
  const io = makeWriters(options);
  const json = options.json === true;
  let config: ResolvedRuntimeConfig;
  try {
    config = loadRuntimeConfig({ env: options.env ?? process.env, mode: "qq", overrides: options.overrides });
  } catch (error) {
    return reportFailure(error, options, io);
  }
  let runtime: RoostRuntime;
  try {
    runtime = await createRoostRuntime(runtimeOptions(config, options));
  } catch (error) {
    return reportFailure(error, options, io);
  }
  const appId = config.qq?.appId ?? "";
  if (json) {
    io.writeOut(`${JSON.stringify({ ok: true, event: "listening", mode: "qq", appId, model: config.ai.model, dataDir: runtime.summary.dataDir })}\n`);
  } else {
    io.writeOut(`roost run: listening as ${appId}\n`);
  }
  if (options.wait !== false) await waitForSignals(options.signal, options.handleSignals !== false);
  await runtime.dispose();
  return 0;
}

class LineBuffer {
  private items: Array<string | null> = [];
  private waiters: Array<(item: string | null) => void> = [];
  private closed = false;

  push(item: string | null): void {
    if (this.closed && item !== null) return;
    if (item === null) this.closed = true;
    const waiter = this.waiters.shift();
    if (waiter) waiter(item);
    else this.items.push(item);
  }

  next(): Promise<string | null> {
    if (this.items.length > 0) return Promise.resolve(this.items.shift()!);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

function createStdinSource(stream: ChatStdinLike): ChatLineSource {
  let closed = false;
  let ended = false;
  const buffer: string[] = [];
  let onLine: (line: string) => void = () => {};
  let onEnd: () => void = () => {};
  const flushLine = (raw: string): void => {
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    onLine(text);
  };
  const emitLines = (): void => {
    let combined = buffer.join("");
    let index = combined.indexOf("\n");
    while (index !== -1) {
      flushLine(combined.slice(0, index));
      combined = combined.slice(index + 1);
      index = combined.indexOf("\n");
    }
    buffer.length = 0;
    if (combined.length > 0) buffer.push(combined);
  };
  const handleData = (chunk: unknown): void => {
    if (closed) return;
    buffer.push(String(chunk));
    emitLines();
  };
  const handleEnd = (): void => {
    if (closed || ended) return;
    ended = true;
    if (buffer.join("").length > 0) {
      flushLine(buffer.join(""));
      buffer.length = 0;
    }
    onEnd();
  };
  return {
    start(lineHandler, endHandler) {
      onLine = lineHandler;
      onEnd = endHandler;
      stream.setEncoding?.("utf8");
      stream.on("data", handleData);
      stream.on("end", handleEnd);
      stream.on("close", handleEnd);
      stream.resume?.();
    },
    close() {
      if (closed) return;
      closed = true;
      stream.off("data", handleData);
      stream.off("end", handleEnd);
      stream.off("close", handleEnd);
      stream.pause?.();
    },
  };
}

function createLinesSource(lines: readonly string[]): ChatLineSource {
  return {
    start(onLine, onEnd) {
      queueMicrotask(() => {
        for (const line of lines) onLine(line);
        onEnd();
      });
    },
    close() {},
  };
}

function cleanChatLine(raw: string): { line?: string; error?: string } {
  if (raw.length > MAX_CHAT_LINE_LENGTH) {
    return { error: `input line exceeds maximum length of ${MAX_CHAT_LINE_LENGTH} characters` };
  }
  let out = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0)!;
    if (code === 9) out += ch;
    else if (code >= 32 && code !== 127) out += ch;
  }
  const trimmed = out.trim();
  return trimmed.length === 0 ? {} : { line: trimmed };
}

function replyText(message: Message): string {
  const parts: string[] = [];
  for (const segment of message.segments) {
    if (segment.type !== "text" && segment.type !== "markdown") continue;
    if (typeof segment.text === "string") parts.push(segment.text);
  }
  return parts.join("");
}

interface ChatLoopControl {
  queue: LineBuffer;
  finishing: boolean;
  stopping: boolean;
  finish: () => Promise<void>;
}

function createChatLoopControl(runtime: RoostRuntime, source: ChatLineSource): ChatLoopControl {
  const queue = new LineBuffer();
  const control: ChatLoopControl = {
    queue,
    finishing: false,
    stopping: false,
    finish: async () => {
      if (control.finishing) return;
      control.finishing = true;
      source.close();
      queue.push(null);
      await runtime.dispose();
    },
  };
  return control;
}

function pushChatLine(raw: string, control: ChatLoopControl, io: IoWriters, options: AgentCliOptions): void {
  if (control.finishing) return;
  const cleaned = cleanChatLine(raw);
  if (cleaned.error) {
    io.writeError(LINE_LIMIT_ERROR_CODE, cleaned.error, options.json === true);
    return;
  }
  if (cleaned.line) control.queue.push(cleaned.line);
}

function attachChatInterrupts(onInterrupt: () => void, options: AgentCliOptions): () => void {
  const useProcessSignals = options.handleSignals ?? (options.lines === undefined && options.source === undefined);
  const externalSignal = options.signal;
  if (useProcessSignals) {
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onInterrupt);
  }
  externalSignal?.addEventListener("abort", onInterrupt, { once: true });
  return () => {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
    externalSignal?.removeEventListener("abort", onInterrupt);
  };
}

function shouldStopChat(control: ChatLoopControl, item: string | null): boolean {
  if (item === null) return true;
  if (control.stopping) return true;
  return item === EXIT_COMMAND;
}

async function drainChatQueue(input: {
  runtime: RoostRuntime;
  control: ChatLoopControl;
  io: IoWriters;
  options: AgentCliOptions;
}): Promise<void> {
  const { runtime, control, io, options } = input;
  const bridge = runtime.local!;
  while (!control.stopping) {
    const item = await control.queue.next();
    if (shouldStopChat(control, item)) return;
    try {
      bridge.send({ text: item as string });
    } catch (error) {
      if (control.finishing) return;
      const detail = scrub(error instanceof Error ? error.message : String(error), envSecrets(options));
      io.writeError(LINE_LIMIT_ERROR_CODE, detail, options.json === true);
      continue;
    }
    await runtime.whenIdle();
  }
}

async function runChatLoop(input: {
  runtime: RoostRuntime;
  source: ChatLineSource;
  options: AgentCliOptions;
  io: IoWriters;
}): Promise<void> {
  const { runtime, source, options, io } = input;
  const control = createChatLoopControl(runtime, source);
  const onInterrupt = (): void => {
    control.stopping = true;
    void control.finish();
  };
  source.start((raw) => pushChatLine(raw, control, io, options), () => control.queue.push(null));
  const detach = attachChatInterrupts(onInterrupt, options);
  try {
    if (options.signal?.aborted) onInterrupt();
    await drainChatQueue({ runtime, control, io, options });
  } finally {
    await control.finish();
    detach();
  }
}

export async function runChatCommand(options: AgentCliOptions = {}): Promise<number> {
  const io = makeWriters(options);
  const json = options.json === true;
  let config: ResolvedRuntimeConfig;
  try {
    config = loadRuntimeConfig({ env: options.env ?? process.env, mode: "local", overrides: options.overrides });
  } catch (error) {
    return reportFailure(error, options, io);
  }
  let runtime: RoostRuntime;
  try {
    runtime = await createRoostRuntime(runtimeOptions(config, options));
  } catch (error) {
    return reportFailure(error, options, io);
  }
  if (!runtime.local) {
    await runtime.dispose();
    io.writeError("ROOST-E-RUNTIME-003", "local adapter is unavailable", json);
    return 1;
  }
  const unsubscribe = runtime.local.replies((message) => {
    if (json) {
      io.writeOut(`${JSON.stringify({ ok: true, event: "reply", id: message.id, text: replyText(message), timestamp: message.timestamp })}\n`);
    } else {
      io.writeOut(`${replyText(message)}\n`);
    }
  });
  if (json) io.writeOut(`${JSON.stringify({ ok: true, event: "ready", mode: "local", summary: runtime.summary })}\n`);
  try {
    const source = options.source ?? (options.lines !== undefined ? createLinesSource(options.lines) : createStdinSource(options.stdin ?? (process.stdin as unknown as ChatStdinLike)));
    await runChatLoop({ runtime, source, options, io });
  } finally {
    unsubscribe();
    await runtime.dispose();
  }
  if (json) io.writeOut(`${JSON.stringify({ ok: true, event: "closed" })}\n`);
  return 0;
}

export async function runAgentCli(command: "run" | "chat", options: AgentCliOptions = {}): Promise<number> {
  if (command === "run") return runRunCommand(options);
  if (command === "chat") return runChatCommand(options);
  return 2;
}
