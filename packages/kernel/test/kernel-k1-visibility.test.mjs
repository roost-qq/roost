// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createContext } from "../src/index.ts";

function deferred() {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

test("k1: gated consumer stays LOADING and staging stays invisible while provider is LOADING", async () => {
  const ctx = createContext();
  let calls = 0;
  const consumer = ctx.plugin({
    name: "k1.consumer",
    inject: ["k1.up"],
    apply(c) {
      c.on("k1.evt", () => {
        calls += 1;
      });
    },
  });
  const gate = deferred();
  const provider = ctx.plugin({
    name: "k1.provider",
    async apply(c) {
      c.provide("k1.up", 42);
      await gate.gate;
    },
  });
  assert.equal(provider.state, "LOADING");
  assert.equal(consumer.state, "LOADING");
  assert.equal(ctx.has("k1.up"), false);
  assert.equal(ctx.get("k1.up"), undefined);
  ctx.emit("k1.evt");
  assert.equal(calls, 0);
  gate.release();
  await provider.ready;
  assert.equal(provider.state, "ACTIVE");
  assert.equal(consumer.state, "ACTIVE");
  assert.equal(ctx.get("k1.up"), 42);
  await ctx.dispose();
});

test("k1: commit activates the consumer with the committed service value", async () => {
  const ctx = createContext();
  let observed;
  const consumer = ctx.plugin({
    name: "k1.consumer",
    inject: ["k1.up"],
    apply(c) {
      observed = c.get("k1.up");
    },
  });
  const gate = deferred();
  const provider = ctx.plugin({
    name: "k1.provider",
    async apply(c) {
      c.provide("k1.up", "hello");
      await gate.gate;
    },
  });
  assert.equal(consumer.state, "LOADING");
  gate.release();
  await provider.ready;
  await consumer.ready;
  assert.equal(observed, "hello");
  assert.equal(consumer.state, "ACTIVE");
  await ctx.dispose();
});

test("k1: provider failure discards the staged generation and never activates the consumer", async () => {
  const ctx = createContext();
  let calls = 0;
  const consumer = ctx.plugin({
    name: "k1.consumer",
    inject: ["k1.up"],
    apply(c) {
      c.on("k1.evt", () => {
        calls += 1;
      });
      c.provide("k1.derived", true);
    },
  });
  const gate = deferred();
  const provider = ctx.plugin({
    name: "k1.provider",
    async apply(c) {
      c.provide("k1.up", 42);
      await gate.gate;
      throw new Error("provider boom");
    },
  });
  assert.equal(consumer.state, "LOADING");
  gate.release();
  await assert.rejects(provider.ready, /provider boom/);
  assert.equal(consumer.state, "DISPOSED");
  assert.equal(ctx.has("k1.up"), false);
  assert.equal(ctx.has("k1.derived"), false);
  assert.equal(ctx.fibers.length, 0);
  ctx.emit("k1.evt");
  assert.equal(calls, 0);
  await ctx.dispose();
});

test("k1: consumer ready rejects promptly when the provider fails", async () => {
  const ctx = createContext();
  const consumer = ctx.plugin({ name: "k1.consumer", inject: ["k1.up"], apply() {} });
  const gate = deferred();
  const provider = ctx.plugin({
    name: "k1.provider",
    async apply(c) {
      c.provide("k1.up", 1);
      await gate.gate;
      throw new Error("late boom");
    },
  });
  assert.equal(consumer.state, "LOADING");
  gate.release();
  const outcome = await Promise.race([
    consumer.ready.then(
      () => "resolved",
      (error) => `rejected: ${error.message}`,
    ),
    new Promise((resolve) => setTimeout(() => resolve("pending"), 30)),
  ]);
  assert.match(outcome, /^rejected: late boom$/);
  await assert.rejects(provider.ready, /late boom/);
  await ctx.dispose();
});

test("k1: sync apply failure discards staged services and listeners without residue", async () => {
  const ctx = createContext();
  let calls = 0;
  assert.throws(
    () =>
      ctx.plugin({
        name: "k1.sync-broken",
        apply(c) {
          c.provide("k1.s1", 1);
          c.on("k1.evt", () => {
            calls += 1;
          });
          c.provide("k1.s2", 2);
          throw "k1 string boom";
        },
      }),
    (error) => error === "k1 string boom",
  );
  assert.equal(ctx.has("k1.s1"), false);
  assert.equal(ctx.has("k1.s2"), false);
  ctx.emit("k1.evt");
  assert.equal(calls, 0);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("k1: async apply rejection discards staged registrations", async () => {
  const ctx = createContext();
  let calls = 0;
  const fiber = ctx.plugin({
    name: "k1.async-broken",
    async apply(c) {
      c.provide("k1.svc", 1);
      c.on("k1.evt", () => {
        calls += 1;
      });
      await Promise.resolve();
      throw new Error("async staged boom");
    },
  });
  await assert.rejects(fiber.ready, /async staged boom/);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k1.svc"), false);
  ctx.emit("k1.evt");
  assert.equal(calls, 0);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("k1: staged services are visible to the owning fiber but not externally", async () => {
  const ctx = createContext();
  const seen = {};
  const gate = deferred();
  const provider = ctx.plugin({
    name: "k1.self",
    async apply(c) {
      c.provide("k1.self.svc", 7);
      seen.value = c.get("k1.self.svc");
      seen.has = c.has("k1.self.svc");
      await gate.gate;
    },
  });
  assert.equal(seen.value, 7);
  assert.equal(seen.has, true);
  assert.equal(ctx.has("k1.self.svc"), false);
  gate.release();
  await provider.ready;
  assert.equal(ctx.get("k1.self.svc"), 7);
  await ctx.dispose();
});

test("k1: events emitted before commit never reach staged listeners and are not buffered", async () => {
  const ctx = createContext();
  let calls = 0;
  const gate = deferred();
  const provider = ctx.plugin({
    name: "k1.listener",
    async apply(c) {
      c.on("k1.msg", () => {
        calls += 1;
      });
      await gate.gate;
    },
  });
  ctx.emit("k1.msg");
  ctx.emit("k1.msg");
  assert.equal(calls, 0);
  gate.release();
  await provider.ready;
  assert.equal(calls, 0, "pre-commit events must not be replayed after commit");
  ctx.emit("k1.msg");
  assert.equal(calls, 1);
  await ctx.dispose();
});

test("k1: disposing a LOADING fiber discards its staged registrations", async () => {
  const ctx = createContext();
  let calls = 0;
  const gate = deferred();
  const fiber = ctx.plugin({
    name: "k1.dispose-staged",
    async apply(c) {
      c.provide("k1.d.svc", 1);
      c.on("k1.evt", () => {
        calls += 1;
      });
      await gate.gate;
    },
  });
  assert.equal(ctx.has("k1.d.svc"), false);
  await fiber.dispose();
  assert.equal(fiber.state, "DISPOSED");
  gate.release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(ctx.has("k1.d.svc"), false);
  ctx.emit("k1.evt");
  assert.equal(calls, 0);
  await assert.rejects(fiber.ready, /disposed/);
  await ctx.dispose();
});

test("k1: generation commit skips a gated member disposed before commit", async () => {
  const ctx = createContext();
  const gate = deferred();
  let memberFiber;
  const provider = ctx.plugin({
    name: "k1.gen.provider",
    async apply(c) {
      c.provide("k1.p.svc", 1);
      memberFiber = c.plugin({
        name: "k1.gen.member",
        inject: ["k1.p.svc"],
        apply(cc) {
          cc.provide("k1.m.svc", 2);
        },
      });
      await gate.gate;
    },
  });
  assert.equal(memberFiber.state, "LOADING");
  await memberFiber.dispose();
  assert.equal(memberFiber.state, "DISPOSED");
  gate.release();
  await provider.ready;
  assert.equal(provider.state, "ACTIVE");
  assert.equal(ctx.has("k1.p.svc"), true);
  assert.equal(ctx.has("k1.m.svc"), false);
  assert.deepEqual(ctx.fibers, [provider]);
  await ctx.dispose();
});
