// SPDX-License-Identifier: MPL-2.0
/**
 * Runtime bootstrap for @roost/host-dsh: resolves the isolated data directory,
 * creates a Roost kernel on the Node Host API, mounts the probe module,
 * performs one event round trip, writes the evidence JSON and returns a
 * cleanup handle.
 */
import { createContext, type Fiber, type Kernel } from "@roost/kernel";
import { createNodeHostRuntime, type NodeHost } from "@roost/host-node";
import {
  HOST_SERVICE,
  PROBE_PING_EVENT,
  PROBE_PONG_EVENT,
  PROBE_SERVICE,
  createProbeModule,
  createProbeState,
  type ProbeState,
} from "./probe.js";

export const EVIDENCE_SCHEMA = "roost.host-dsh.evidence@1";
export const DEFAULT_EVIDENCE_FILE = "evidence.json";

export interface DshLogger {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface DshContext {
  logger?: DshLogger;
  effect?(setup: () => (() => void | Promise<void>) | void): unknown;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  [key: string]: unknown;
}

export interface HostDshOptions {
  dataDir?: string;
  evidence?: string;
  env?: Record<string, string | undefined>;
}

export interface KernelFiberSnapshot {
  id: number;
  name: string;
  state: string;
}

export interface EventRoundTripEvidence {
  event: string;
  replyEvent: string;
  token: string;
  received: unknown[];
  ok: boolean;
}

export interface HostDshEvidence {
  schema: string;
  plugin: string;
  pluginName: string;
  timestamp: string;
  pid: number;
  node: string;
  execPath: string;
  platform: string;
  arch: string;
  runtime: { node: string; v8: string; electron: string | null };
  dataDir: string;
  evidenceTarget: string;
  evidencePath: string;
  kernel: { active: string; fibers: KernelFiberSnapshot[] };
  eventRoundTrip: EventRoundTripEvidence;
  probe: { service: string; timerActive: boolean; events: number };
}

export interface HostDshRuntime {
  readonly kernel: Kernel;
  readonly host: NodeHost;
  readonly probe: ProbeState;
  readonly dataDir: string;
  readonly evidenceTarget: string;
  readonly evidencePath: string;
  readonly evidence: HostDshEvidence;
  dispose(): Promise<void>;
}

interface ResolvedOptions {
  dataDir: string;
  evidenceTarget: string;
}

interface EvidenceInput {
  host: NodeHost;
  fiber: Fiber;
  kernel: Kernel;
  probe: ProbeState;
  token: string;
  received: unknown[];
  evidenceTarget: string;
}

function trimSlash(value: string): string {
  return value.replace(/[\\/]+$/, "");
}

function isAbsolutePath(value: string): boolean {
  return /^([A-Za-z]:[\\/]|[\\/])/.test(value);
}

function pickEnv(env: Record<string, string | undefined>, keys: string[]): string {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return "";
}

/** Prefer ROOST_DATA_DIR; otherwise use an isolated directory under the OS temp dir. */
export function resolveDataDir(env: Record<string, string | undefined> = process.env): string {
  const explicit = pickEnv(env, ["ROOST_DATA_DIR"]);
  if (explicit) return explicit;
  const base = pickEnv(env, ["TEMP", "TMPDIR", "TMP"]) || ".";
  return `${trimSlash(base)}/roost-host-dsh`;
}

/** Prefer ROOST_HOST_DSH_EVIDENCE; otherwise evidence.json inside the data directory. */
export function resolveEvidenceTarget(env: Record<string, string | undefined> = process.env): string {
  return pickEnv(env, ["ROOST_HOST_DSH_EVIDENCE"]) || DEFAULT_EVIDENCE_FILE;
}

export function joinDisplayPath(dataDir: string, target: string): string {
  if (isAbsolutePath(target)) return target;
  return `${trimSlash(dataDir)}/${target}`;
}

function resolveOptions(options: HostDshOptions, env: Record<string, string | undefined>): ResolvedOptions {
  const dataDir = options.dataDir?.trim() || resolveDataDir(env);
  const evidenceTarget = options.evidence?.trim() || resolveEvidenceTarget(env);
  return { dataDir, evidenceTarget };
}

function writeReadyLog(ctx: DshContext, line: string): void {
  const info = ctx.logger?.info;
  if (typeof info === "function") {
    try {
      info.call(ctx.logger, line);
    } catch {
      /* logger failures must not break activation; stdout below stays authoritative */
    }
  }
  console.log(line);
}

function mountProbe(kernel: Kernel, host: NodeHost, probe: ProbeState): Fiber {
  kernel.provide(HOST_SERVICE, host);
  const fiber = kernel.plugin(createProbeModule(probe));
  if (fiber.state !== "ACTIVE") {
    throw new Error(`host-dsh: probe module did not activate (state=${fiber.state})`);
  }
  return fiber;
}

function runRoundTrip(kernel: Kernel, token: string): unknown[] {
  const received: unknown[] = [];
  const off = kernel.on(PROBE_PONG_EVENT, (payload) => {
    received.push(payload);
  });
  kernel.emit(PROBE_PING_EVENT, token);
  off();
  const echoed = received[0] as { echo?: unknown } | undefined;
  if (received.length !== 1 || echoed?.echo !== token) {
    throw new Error("host-dsh: event round trip failed");
  }
  return received;
}

function buildEvidence(input: EvidenceInput): HostDshEvidence {
  const { host, fiber, kernel, probe, token, received, evidenceTarget } = input;
  return {
    schema: EVIDENCE_SCHEMA,
    plugin: "@roost/host-dsh",
    pluginName: "roost-host",
    timestamp: new Date(host.now()).toISOString(),
    pid: process.pid,
    node: process.version,
    execPath: process.execPath,
    platform: process.platform,
    arch: process.arch,
    runtime: {
      node: process.versions.node,
      v8: process.versions.v8,
      electron: process.versions.electron ?? null,
    },
    dataDir: host.dataDir,
    evidenceTarget,
    evidencePath: joinDisplayPath(host.dataDir, evidenceTarget),
    kernel: {
      active: fiber.state,
      fibers: kernel.fibers.map((item) => ({ id: item.id, name: item.name, state: item.state })),
    },
    eventRoundTrip: {
      event: PROBE_PING_EVENT,
      replyEvent: PROBE_PONG_EVENT,
      token,
      received,
      ok: true,
    },
    probe: {
      service: PROBE_SERVICE,
      timerActive: probe.timerActive,
      events: probe.received.length,
    },
  };
}

async function writeEvidence(host: NodeHost, target: string, evidence: HostDshEvidence): Promise<void> {
  try {
    await host.fs.writeText(target, `${JSON.stringify(evidence, null, 2)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`host-dsh: failed to write evidence "${target}": ${message}`);
  }
}

function readyLine(kernel: Kernel, evidencePath: string): string {
  const fibers = kernel.fibers.map((item) => `${item.name}:${item.state}`).join(",");
  return (
    `HOST-DSH-READY plugin=@roost/host-dsh node=${process.version} platform=${process.platform}/${process.arch} ` +
    `fibers=${fibers} roundTrip=ok evidence=${evidencePath}`
  );
}

export async function startHostDsh(ctx: DshContext, options: HostDshOptions = {}): Promise<HostDshRuntime> {
  if (!ctx || typeof ctx !== "object") {
    throw new Error("host-dsh: invalid DSH context: expected an object");
  }
  const env = options.env ?? process.env;
  const { dataDir, evidenceTarget } = resolveOptions(options, env);
  const nodeRuntime = createNodeHostRuntime({ dataDir });
  const host = nodeRuntime.host;
  const kernel = createContext();
  const probe = createProbeState();
  let disposed = false;

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    try {
      await kernel.dispose();
    } finally {
      nodeRuntime.closeAll();
    }
  };

  try {
    const fiber = mountProbe(kernel, host, probe);
    const token = host.uuid();
    const received = runRoundTrip(kernel, token);
    const evidencePath = joinDisplayPath(host.dataDir, evidenceTarget);
    const evidence = buildEvidence({ host, fiber, kernel, probe, token, received, evidenceTarget });
    await writeEvidence(host, evidenceTarget, evidence);
    writeReadyLog(ctx, readyLine(kernel, evidencePath));
    return {
      kernel,
      host,
      probe,
      dataDir: host.dataDir,
      evidenceTarget,
      evidencePath,
      evidence,
      dispose,
    };
  } catch (error) {
    await dispose().catch(() => {
      /* keep the original failure visible */
    });
    throw error;
  }
}
