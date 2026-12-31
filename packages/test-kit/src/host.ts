// SPDX-License-Identifier: MPL-2.0
/**
 * In-memory test host: a kernel context plus virtual clock and event recorders.
 */
import { createContext, type Context, type Fiber, type ModuleDefinition } from "@roost/kernel";
import type { Message } from "@roost/sdk";
import { createVirtualClock, type VirtualClock } from "./clock.js";

export interface HostEvent {
  type: string;
  message: Message;
  at: number;
}

export interface TestHostModule {
  module: ModuleDefinition;
  config?: unknown;
}

export interface TestHostOptions {
  clock?: VirtualClock;
  modules?: TestHostModule[];
}

export interface TestHost {
  ctx: Context;
  clock: VirtualClock;
  events: HostEvent[];
  sent: Message[];
  dispose(): Promise<void>;
  load<C>(module: ModuleDefinition<C>, config?: C): Fiber;
  emitMessage(message: Message): void;
  advance(ms: number): Promise<void>;
}

export function createTestHost(options: TestHostOptions = {}): TestHost {
  const clock = options.clock ?? createVirtualClock();
  const ctx = createContext();
  const events: HostEvent[] = [];
  const sent: Message[] = [];

  ctx.on("message.received", (message) => {
    events.push({ type: "message.received", message: message as Message, at: clock.now() });
  });
  ctx.on("message.sent", (message) => {
    sent.push(message as Message);
  });

  function load<C>(module: ModuleDefinition<C>, config?: C): Fiber {
    return ctx.plugin(module, config);
  }

  function emitMessage(message: Message): void {
    ctx.emit("message.received", message);
  }

  async function dispose(): Promise<void> {
    await ctx.dispose();
  }

  for (const entry of options.modules ?? []) load(entry.module, entry.config);

  return {
    ctx,
    clock,
    events,
    sent,
    dispose,
    load,
    emitMessage,
    advance: (ms) => clock.advance(ms),
  };
}
