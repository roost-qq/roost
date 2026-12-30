// SPDX-License-Identifier: MPL-2.0
/**
 * Minimal probe module mounted by @roost/host-dsh inside the Roost kernel.
 * It injects the Host API service, performs an event round trip and registers
 * reversible side effects (listener, service, timer) that must be released on
 * kernel disposal.
 */
import type { Context, ModuleDefinition } from "@roost/kernel";
import type { NodeHost } from "@roost/host-node";

export const HOST_SERVICE = "host@1";
export const PROBE_SERVICE = "host-dsh.probe@1";
export const PROBE_MODULE_NAME = "host-dsh-probe";
export const PROBE_PING_EVENT = "probe.ping";
export const PROBE_PONG_EVENT = "probe.pong";

export interface ProbeState {
  readonly received: unknown[];
  timerActive: boolean;
  disposed: boolean;
}

export interface ProbeService {
  readonly dataDir: string;
  readonly node: string;
  receivedCount(): number;
}

export function createProbeState(): ProbeState {
  return { received: [], timerActive: false, disposed: false };
}

export function createProbeModule(state: ProbeState): ModuleDefinition<undefined> {
  return {
    name: PROBE_MODULE_NAME,
    inject: [HOST_SERVICE],
    apply(ctx: Context): void {
      const host = ctx.get<NodeHost>(HOST_SERVICE);
      if (!host) throw new Error("host-dsh-probe: host@1 service is unavailable");
      const service: ProbeService = {
        dataDir: host.dataDir,
        node: host.platform.node,
        receivedCount: () => state.received.length,
      };
      ctx.provide(PROBE_SERVICE, service);
      ctx.on(PROBE_PING_EVENT, (payload) => {
        state.received.push(payload);
        ctx.emit(PROBE_PONG_EVENT, { echo: payload, from: PROBE_MODULE_NAME });
      });
      ctx.effect(() => {
        const timer = setTimeout(() => {
          /* unreferenced keep-alive probe timer; cleared by the disposer below */
        }, 60_000);
        timer.unref?.();
        state.timerActive = true;
        return () => {
          clearTimeout(timer);
          state.timerActive = false;
          state.disposed = true;
        };
      });
    },
  };
}
