// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createContext } from "../dist/index.js";

test("effects run in LIFO order on dispose", async () => {
  const ctx = createContext();
  const order = [];
  ctx.effect(() => {
    order.push("a:setup");
    return () => order.push("a:cleanup");
  });
  ctx.effect(() => {
    order.push("b:setup");
    return () => order.push("b:cleanup");
  });
  await ctx.dispose();
  assert.deepEqual(order, ["a:setup", "b:setup", "b:cleanup", "a:cleanup"]);
});

test("plugin waits in PENDING until injected services exist", async () => {
  const ctx = createContext();
  const events = [];
  const fiber = ctx.plugin({
    name: "consumer",
    inject: ["greeter"],
    apply(c) {
      const greeter = c.get("greeter");
      events.push(`active:${greeter}`);
      c.on("ping", (v) => events.push(`ping:${v}`));
      return () => events.push("disposed");
    },
  });
  assert.equal(fiber.state, "PENDING");
  ctx.provide("greeter", "hi");
  assert.equal(fiber.state, "ACTIVE");
  ctx.emit("ping", 1);
  await fiber.dispose();
  assert.equal(fiber.state, "DISPOSED");
  ctx.emit("ping", 2);
  assert.deepEqual(events, ["active:hi", "ping:1", "disposed"]);
  await ctx.dispose();
});

test("disposing a plugin removes its listeners and services", async () => {
  const ctx = createContext();
  let hits = 0;
  const fiber = ctx.plugin({
    name: "listener",
    apply(c) {
      c.on("msg", () => hits++);
      c.provide("svc", { ok: true });
    },
  });
  assert.equal(fiber.state, "ACTIVE");
  assert.equal(ctx.has("svc"), true);
  await fiber.dispose();
  assert.equal(ctx.has("svc"), false);
  ctx.emit("msg");
  assert.equal(hits, 0);
  await ctx.dispose();
});

test("child plugin is disposed with its parent", async () => {
  const ctx = createContext();
  let childDisposed = false;
  const parent = ctx.plugin({
    name: "parent",
    apply(c) {
      c.plugin({
        name: "child",
        apply(cc) {
          cc.on("x", () => {});
          return () => {
            childDisposed = true;
          };
        },
      });
    },
  });
  await parent.dispose();
  assert.equal(childDisposed, true);
  await ctx.dispose();
});

test("providing a duplicate service name throws", async () => {
  const ctx = createContext();
  ctx.provide("dup", 1);
  assert.throws(() => ctx.provide("dup", 2), /already provided/);
  await ctx.dispose();
});
