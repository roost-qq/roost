// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/host-dsh — DSH (DeepSeek Harness) plugin entry for the Roost host shell.
 *
 * DSH 0.4.0-rc.2 loads this module as a Cordis plugin: the named exports
 * `name` and `inject` describe the plugin and `apply(ctx)` mounts a Roost
 * kernel inside the DSH process, runs the probe module and returns the
 * cleanup disposer that Cordis invokes when the plugin unloads.
 */
import {
  startHostDsh,
  type DshContext,
  type HostDshOptions,
  type HostDshRuntime,
} from "./runtime.js";
export {
  HOST_SERVICE,
  PROBE_MODULE_NAME,
  PROBE_PING_EVENT,
  PROBE_PONG_EVENT,
  PROBE_SERVICE,
  createProbeModule,
  createProbeState,
  type ProbeService,
  type ProbeState,
} from "./probe.js";
export {
  DEFAULT_EVIDENCE_FILE,
  EVIDENCE_SCHEMA,
  joinDisplayPath,
  resolveDataDir,
  resolveEvidenceTarget,
  startHostDsh,
  type DshContext,
  type DshLogger,
  type EventRoundTripEvidence,
  type HostDshEvidence,
  type HostDshOptions,
  type HostDshRuntime,
  type KernelFiberSnapshot,
} from "./runtime.js";

export const name = "roost-host";
export const inject: string[] = [];
export const HOST_DSH_HANDLE = "__roostHost";

export type HostDshDisposer = () => Promise<void>;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return Boolean(value && typeof (value as { then?: unknown }).then === "function");
}

function clearHandle(ctx: DshContext, runtime: HostDshRuntime): void {
  try {
    if (ctx[HOST_DSH_HANDLE] === runtime) ctx[HOST_DSH_HANDLE] = undefined;
  } catch {
    /* frozen or proxied contexts cannot be cleaned; the runtime is already disposed */
  }
}

async function registerEffect(
  ctx: DshContext,
  effect: NonNullable<DshContext["effect"]>,
  runtime: HostDshRuntime,
  dispose: HostDshDisposer,
): Promise<void> {
  try {
    // Call the effect as a method of the DSH context: real Cordis hosts (and
    // `this`-sensitive mocks) read registration state from `this`, so a
    // detached call would silently lose cleanups.
    const registration = effect.call(ctx, () => dispose);
    if (isThenable(registration)) await registration;
  } catch (error) {
    await runtime.dispose().catch(() => {
      /* keep the original registration failure visible */
    });
    clearHandle(ctx, runtime);
    throw error;
  }
}

/**
 * Cordis plugin body. Resolves after the kernel is active, the event round
 * trip succeeded and the evidence JSON is on disk; returns the async disposer.
 */
export async function apply(ctx: DshContext, options: HostDshOptions = {}): Promise<HostDshDisposer> {
  if (!ctx || typeof ctx !== "object") {
    throw new Error("host-dsh: invalid DSH context: expected an object");
  }
  const runtime: HostDshRuntime = await startHostDsh(ctx, options);
  const dispose: HostDshDisposer = () => runtime.dispose();
  try {
    ctx[HOST_DSH_HANDLE] = runtime;
  } catch {
    /* frozen or proxied contexts are fine; tests can still use the returned disposer */
  }
  if (typeof ctx.effect === "function") {
    await registerEffect(ctx, ctx.effect, runtime, dispose);
  }
  return dispose;
}
