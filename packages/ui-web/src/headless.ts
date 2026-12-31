// SPDX-License-Identifier: MPL-2.0
/**
 * Headless sandbox protocol: stdin line-delimited JSON commands, stdout
 * line-delimited JSON responses. Unknown or malformed commands produce a
 * structured `{ok:false,error}` line and the loop continues; EOF finishes
 * with exit code 0 (caller disposes the session).
 *
 * Commands: send_message, inspect_events, inspect_store, snapshot, restore,
 * reset, list_scenarios, run_scenario (the last two require injected tools).
 */
import { UiWebError } from "./errors.js";
import type { SandboxSession } from "./sandbox.js";
import type { SandboxScenarioInfo, SandboxScenarioResultPayload } from "./sandbox-tools.js";

export const HEADLESS_MAX_LINE_BYTES = 64 * 1024;
export const HEADLESS_ERROR_INVALID_COMMAND: UiWebError["code"] = "ROOST-E-SANDBOX-002";

export interface HeadlessLineSource {
  start(onLine: (line: string) => void, onEnd: () => void): void;
  close(): void;
}

export interface SandboxHeadlessOptions {
  session: SandboxSession;
  output: (line: string) => void;
  input: HeadlessLineSource;
  scenarios?: { list(): SandboxScenarioInfo[]; run(ref: { id?: string; path?: string }): Promise<SandboxScenarioResultPayload> };
}

export interface SandboxHeadless {
  run(): Promise<void>;
  handleLine(line: string): Promise<void>;
  close(): void;
}

interface LineBuffer {
  push(item: string | null): void;
  next(): Promise<string | null>;
}

function createLineBuffer(): LineBuffer {
  const items: Array<string | null> = [];
  const waiters: Array<(item: string | null) => void> = [];
  let closed = false;
  return {
    push(item) {
      if (closed && item !== null) return;
      if (item === null) closed = true;
      const waiter = waiters.shift();
      if (waiter) waiter(item);
      else items.push(item);
    },
    next() {
      const queued = items.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidCommand(message: string): UiWebError {
  return new UiWebError(HEADLESS_ERROR_INVALID_COMMAND, message);
}

function requireCommandName(parsed: unknown): string {
  if (!isRecord(parsed)) throw invalidCommand("command line must be a JSON object");
  const command = (parsed as Record<string, unknown>).command;
  if (typeof command !== "string") throw invalidCommand("command must be a string");
  if (command.length === 0) throw invalidCommand("command must be a non-empty string");
  return command;
}

function optionalString(record: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw invalidCommand(`${key} must be a string`);
  if (value.length === 0) throw invalidCommand(`${key} must be a string of 1..${max} characters`);
  if (value.length > max) throw invalidCommand(`${key} must be a string of 1..${max} characters`);
  return value;
}

function boundedLimit(record: Record<string, unknown>): number {
  const rawLimit = record.limit;
  const limit = rawLimit === undefined ? 100 : Number(rawLimit);
  if (!Number.isSafeInteger(limit)) throw invalidCommand("limit must be an integer between 1 and 1000");
  if (limit < 1) throw invalidCommand("limit must be an integer between 1 and 1000");
  if (limit > 1000) throw invalidCommand("limit must be an integer between 1 and 1000");
  return limit;
}

type HeadlessCommandHandler = (command: string, record: Record<string, unknown>) => Promise<void>;

/** Builds one handler per supported command; the dispatcher stays a table lookup. */
function createCommandHandlers(input: {
  session: SandboxSession;
  write: (payload: unknown) => void;
  scenarios: SandboxHeadlessOptions["scenarios"];
}): Record<string, HeadlessCommandHandler> {
  const { session, write, scenarios } = input;
  return {
    async send_message(command, record) {
      const text = optionalString(record, "text", 4000);
      if (text === undefined) throw invalidCommand("send_message requires text (1..4000 characters)");
      const senderId = optionalString(record, "senderId", 128);
      const delivery = await session.send({ text, senderId });
      write({ ok: true, command, id: delivery.id, replies: delivery.replies });
    },
    async inspect_events(command, record) {
      write({ ok: true, command, events: session.events(boundedLimit(record)) });
    },
    async inspect_store(command) {
      write({ ok: true, command, store: session.store() });
    },
    async snapshot(command) {
      write({ ok: true, command, snapshot: session.snapshot() });
    },
    async restore(command, record) {
      const id = optionalString(record, "id", 64);
      write({ ok: true, command, restored: session.restore(id) });
    },
    async reset(command) {
      const delivery = await session.reset();
      write({ ok: true, command, id: delivery.id, replies: delivery.replies });
    },
    async list_scenarios(command) {
      if (scenarios === undefined) throw new UiWebError("ROOST-E-SANDBOX-001", "scenario tools are not available");
      write({ ok: true, command, scenarios: scenarios.list() });
    },
    async run_scenario(command, record) {
      if (scenarios === undefined) throw new UiWebError("ROOST-E-SANDBOX-001", "scenario tools are not available");
      const ref = requireScenarioRef(optionalString(record, "id", 128), optionalString(record, "path", 256));
      const result = await scenarios.run(ref);
      write({ ok: true, command, result });
    },
  };
}

function requireScenarioRef(id: string | undefined, path: string | undefined): { id?: string; path?: string } {
  if (id !== undefined) return { id };
  if (path !== undefined) return { path };
  throw invalidCommand("run_scenario requires id or path");
}

export function createSandboxHeadless(options: SandboxHeadlessOptions): SandboxHeadless {
  const { session, output, input, scenarios } = options;
  const queue = createLineBuffer();
  let closed = false;

  const write = (payload: unknown): void => {
    output(`${JSON.stringify(payload)}\n`);
  };

  const handlers = createCommandHandlers({ session, write, scenarios });

  const handle = async (parsed: unknown): Promise<void> => {
    const command = requireCommandName(parsed);
    const handler = handlers[command];
    if (handler === undefined) throw invalidCommand(`unknown command: ${command}`);
    await handler(command, parsed as Record<string, unknown>);
  };

  const parseLine = (trimmed: string): unknown => {
    if (trimmed.length > HEADLESS_MAX_LINE_BYTES) {
      throw invalidCommand(`headless line exceeds ${HEADLESS_MAX_LINE_BYTES} characters`);
    }
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      throw invalidCommand("line is not valid JSON");
    }
  };

  const handleLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    try {
      await handle(parseLine(trimmed));
    } catch (error) {
      const code = error instanceof UiWebError ? error.code : HEADLESS_ERROR_INVALID_COMMAND;
      const message = error instanceof UiWebError ? error.message : "headless command failed";
      write({ ok: false, error: { code, message } });
    }
  };

  return {
    async run(): Promise<void> {
      input.start((line) => queue.push(line), () => queue.push(null));
      try {
        for (;;) {
          const item = await queue.next();
          if (item === null) return;
          await handleLine(item);
        }
      } finally {
        input.close();
      }
    },
    handleLine,
    close() {
      if (closed) return;
      closed = true;
      queue.push(null);
      input.close();
    },
  };
}
