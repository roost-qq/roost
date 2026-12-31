// SPDX-License-Identifier: MPL-2.0
/**
 * Sandbox host: deterministic fake provider (local fetch double, never on the
 * network), an isolated data directory (temp by default, cleaned on dispose;
 * explicit `--data-dir` is preserved) and an in-memory conversation session
 * with snapshot/restore for headless inspection.
 *
 * Real `ROOST_AI_*` and `ROOST_QQ_*` environment values are never read: the
 * sandbox config is built entirely from fixed fake overrides.
 */
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoostRuntime, RuntimeConfigOverrides } from "@roost/runtime";
import { createRoostRuntime, loadRuntimeConfig } from "@roost/runtime";
import { UiWebError } from "./errors.js";
import { subscribeRuntimeEvents, type RuntimeEventSubscription } from "./events.js";

export const SANDBOX_BASE_URL = "http://sandbox.invalid/v1";
export const SANDBOX_API_KEY = "sandbox-local-fake-key";
export const SANDBOX_MODEL = "sandbox-fake-model";
export const SANDBOX_TEMP_PREFIX = "roost-sandbox-";

export type SandboxScript = readonly string[] | ((request: { lastUserText: string }) => string);

export interface SandboxRuntimeOptions {
  dataDir?: string;
  model?: string;
  script?: SandboxScript;
  logger?: (line: string) => void;
  readyTimeoutMs?: number;
}

export interface SandboxRuntimeHandle {
  runtime: RoostRuntime;
  dataDir: string;
  temporary: boolean;
  dispose(): Promise<void>;
}

export interface SandboxSession {
  readonly runtime: RoostRuntime;
  readonly dataDir: string;
  send(input: { text: string; senderId?: string }): Promise<{ id: string; replies: string[] }>;
  events(cap?: number): ReturnType<RuntimeEventSubscription["log"]["list"]>;
  store(): { dataDir: string; dbFile: string; dbFileExists: boolean; botId: string; eventCount: number };
  snapshot(): { id: string; count: number };
  restore(id?: string): { id: string; count: number };
  reset(): Promise<{ id: string; replies: string[] }>;
  dispose(): Promise<void>;
}

function sandboxOverrides(input: { dataDir: string; model: string }): Partial<RuntimeConfigOverrides> {
  return {
    baseUrl: SANDBOX_BASE_URL,
    apiKey: SANDBOX_API_KEY,
    model: input.model,
    dataDir: input.dataDir,
    maxRetries: 0,
    owners: [],
    admins: [],
    adapters: ["local"],
  };
}

function safeRemove(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    /* bounded best-effort cleanup; leftover temp dir is not fatal */
  }
}

/** Extracts the last user message text from an OpenAI-style request body. */
function extractLastUserText(rawBody: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody) as unknown;
  } catch {
    return "";
  }
  if (typeof parsed !== "object" || parsed === null) return "";
  const messages = (parsed as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index] as { role?: unknown; content?: unknown } | undefined;
    if (item?.role !== "user") continue;
    if (typeof item.content !== "string") continue;
    return item.content;
  }
  return "";
}

function resolveFakeContent(script: SandboxScript | undefined, state: { queue: string[] | undefined }, lastUserText: string): string {
  const fallback = `[sandbox] 回声: ${lastUserText}`;
  if (typeof script === "function") return script({ lastUserText });
  return state.queue?.shift() ?? fallback;
}

/** OpenAI-compatible chat completion double: deterministic, never on the network. */
export function createFakeProviderFetch(script?: SandboxScript): typeof fetch {
  const state = { queue: Array.isArray(script) ? [...script] : undefined };
  return async (url: unknown, init?: { body?: unknown }) => {
    void url;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const content = resolveFakeContent(script, state, extractLastUserText(rawBody));
    return new Response(
      JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], model: SANDBOX_MODEL }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

function resolveSandboxDataDir(options: SandboxRuntimeOptions): { dataDir: string; temporary: boolean } {
  const temporary = options.dataDir === undefined;
  if (!temporary) return { dataDir: options.dataDir!, temporary };
  try {
    return { dataDir: mkdtempSync(join(tmpdir(), SANDBOX_TEMP_PREFIX)), temporary };
  } catch (error) {
    throw new UiWebError("ROOST-E-SANDBOX-003", `sandbox data directory cannot be created: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function createSandboxRuntime(options: SandboxRuntimeOptions = {}): Promise<SandboxRuntimeHandle> {
  const { dataDir, temporary } = resolveSandboxDataDir(options);
  const config = loadRuntimeConfig({
    env: {},
    mode: "local",
    overrides: sandboxOverrides({ dataDir, model: options.model ?? SANDBOX_MODEL }),
  });
  try {
    const runtime = await createRoostRuntime({
      config,
      fetchImpl: createFakeProviderFetch(options.script),
      logger: options.logger,
      ...(options.readyTimeoutMs === undefined ? {} : { readyTimeoutMs: options.readyTimeoutMs }),
    });
    return {
      runtime,
      dataDir,
      temporary,
      async dispose(): Promise<void> {
        try {
          await runtime.dispose();
        } finally {
          if (temporary) safeRemove(dataDir);
        }
      },
    };
  } catch (error) {
    if (temporary) safeRemove(dataDir);
    throw new UiWebError("ROOST-E-SANDBOX-003", `sandbox runtime failed to start: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function createSandboxSession(options: SandboxRuntimeOptions = {}): Promise<SandboxSession> {
  const handle = await createSandboxRuntime(options);
  const subscription = subscribeRuntimeEvents(handle.runtime);
  const snapshots = new Map<string, ReturnType<RuntimeEventSubscription["log"]["list"]>>();
  let nextSnapshotId = 1;
  const dispose = async (): Promise<void> => {
    try {
      subscription.close();
    } finally {
      await handle.dispose();
    }
  };
  /**
   * Reply attribution: each request matches only events with an event-seq
   * watermark strictly greater than the newest event recorded before its
   * inbound send. Sends are serialized (one request fully drains before the
   * next starts), so concurrent requests cannot see each other's replies and
   * the watermark survives log eviction (bounded at `limit` events).
   */
  let sendQueue: Promise<unknown> = Promise.resolve();
  const sendAndCollect = (input: { text: string; senderId?: string }): Promise<{ id: string; replies: string[] }> => {
    const run = async (): Promise<{ id: string; replies: string[] }> => {
      const watermark = subscription.log.list(Number.MAX_SAFE_INTEGER).at(-1)?.seq ?? 0;
      const id = handle.runtime.local!.send({
        text: input.text,
        sender: input.senderId === undefined ? undefined : { id: input.senderId },
      });
      await handle.runtime.whenIdle();
      const seen = new Set<string>();
      const replies: string[] = [];
      for (const event of subscription.log.list(Number.MAX_SAFE_INTEGER)) {
        if (event.seq <= watermark) continue;
        if (event.kind !== "outbound") continue;
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        replies.push(event.text);
      }
      return { id, replies };
    };
    const result = sendQueue.then(run, run);
    sendQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  return {
    runtime: handle.runtime,
    dataDir: handle.dataDir,
    send: sendAndCollect,
    events: (cap?: number) => subscription.log.list(cap),
    store() {
      const dbFile = join(handle.dataDir, "roost.db");
      return {
        dataDir: handle.dataDir,
        dbFile: "roost.db",
        dbFileExists: existsSync(dbFile),
        botId: handle.runtime.summary.chatBotId,
        eventCount: subscription.log.size(),
      };
    },
    snapshot() {
      const id = `snap-${nextSnapshotId}`;
      nextSnapshotId += 1;
      const copy = subscription.log.list(Number.MAX_SAFE_INTEGER).map((event) => ({ ...event }));
      snapshots.set(id, copy);
      return { id, count: copy.length };
    },
    restore(id?: string) {
      const key = id ?? [...snapshots.keys()].at(-1);
      if (key === undefined || !snapshots.has(key)) {
        throw new UiWebError("ROOST-E-SANDBOX-002", `unknown snapshot id: ${key ?? "<none>"}`);
      }
      subscription.log.restore(snapshots.get(key)!);
      return { id: key, count: subscription.log.size() };
    },
    reset: () => sendAndCollect({ text: "/reset" }),
    dispose,
  };
}
