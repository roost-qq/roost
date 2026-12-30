// SPDX-License-Identifier: MPL-2.0
/**
 * Kernel module providing `host@1` from the Node host; disposal closes every
 * database opened through the host and removes the service.
 */
import type { Context } from "@roost/kernel";
import { CONTRACTS, type ModuleDefinition } from "@roost/sdk";
import { createNodeHostRuntime, type NodeHostOptions } from "./runtime.js";

export type HostNodeModuleConfig = NodeHostOptions;

export const hostNodeModule: ModuleDefinition<HostNodeModuleConfig> = {
  name: "host-node",
  apply(rawCtx, config = {}) {
    const ctx = rawCtx as Context;
    if (ctx.has(CONTRACTS.host)) {
      return () => {};
    }
    const runtime = createNodeHostRuntime(config);
    let disposed = false;
    const removeService = ctx.provide(CONTRACTS.host, runtime.host);
    return () => {
      if (disposed) return;
      disposed = true;
      try {
        runtime.closeAll();
      } finally {
        removeService();
      }
    };
  },
};
