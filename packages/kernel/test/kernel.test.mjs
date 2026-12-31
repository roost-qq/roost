// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createContext } from "../src/index.ts";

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

test("apply sync throw rolls back provide, on and effect in reverse order", async () => {
  const ctx = createContext();
  const order = [];
  const cleanupCounts = { a: 0, b: 0 };
  assert.throws(
    () =>
      ctx.plugin({
        name: "sync-broken",
        apply(c) {
          c.provide("svc.a", 1);
          c.effect(() => () => {
            cleanupCounts.a += 1;
            order.push("effect:a");
          });
          c.provide("svc.b", 2);
          c.on("evt", () => order.push("listener"));
          c.effect(() => () => {
            cleanupCounts.b += 1;
            order.push("effect:b");
          });
          throw new Error("sync boom");
        },
      }),
    /sync boom/,
  );
  assert.deepEqual(order, ["effect:b", "effect:a"]);
  assert.deepEqual(cleanupCounts, { a: 1, b: 1 });
  assert.equal(ctx.has("svc.a"), false);
  assert.equal(ctx.has("svc.b"), false);
  assert.equal(ctx.fibers.length, 0);
  ctx.emit("evt");
  assert.deepEqual(order, ["effect:b", "effect:a"]);
  await ctx.dispose();
});

test("disposer throwing during sync rollback does not block the rest and rethrows the apply error", async () => {
  const ctx = createContext();
  const order = [];
  let original;
  try {
    ctx.plugin({
      name: "disposer-broken",
      apply(c) {
        c.provide("svc.keep", 1);
        c.effect(() => () => {
          order.push("first");
          throw new Error("disposer boom");
        });
        c.effect(() => () => order.push("second"));
        c.effect(() => () => order.push("third"));
        original = new Error("original apply error");
        throw original;
      },
    });
    assert.fail("expected plugin to throw");
  } catch (error) {
    assert.equal(error, original);
    assert.match(error.message, /original apply error/);
  }
  assert.deepEqual(order, ["third", "second", "first"]);
  assert.equal(ctx.has("svc.keep"), false);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("async apply rejection rolls back disposers, rejects ready and leaves no unhandledRejection", async () => {
  const ctx = createContext();
  const order = [];
  const rejections = [];
  const onUnhandled = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const fiber = ctx.plugin({
      name: "async-broken",
      async apply(c) {
        c.provide("svc.x", 1);
        c.on("evt", () => order.push("listener"));
        c.effect(() => () => order.push("effect"));
        await Promise.resolve();
        throw new Error("async boom");
      },
    });
    await assert.rejects(fiber.ready, /async boom/);
    const ignored = ctx.plugin({
      name: "async-ignored",
      async apply(c) {
        c.provide("svc.y", 2);
        await Promise.resolve();
        throw new Error("ignored boom");
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(rejections.length, 0);
    assert.deepEqual(order, ["effect"]);
    assert.equal(ctx.has("svc.x"), false);
    assert.equal(ctx.has("svc.y"), false);
    assert.equal(fiber.state, "DISPOSED");
    assert.equal(ignored.state, "DISPOSED");
    assert.equal(ctx.fibers.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  await ctx.dispose();
});

test("async apply rejection awaits disposers and attaches disposer errors to the original error", async () => {
  const ctx = createContext();
  const order = [];
  let original;
  const fiber = ctx.plugin({
    name: "async-disposer-broken",
    async apply(c) {
      c.provide("svc.z", 1);
      c.effect(() => async () => {
        await Promise.resolve();
        order.push("first");
        throw new Error("async disposer boom");
      });
      c.effect(() => async () => {
        await Promise.resolve();
        order.push("second");
      });
      await Promise.resolve();
      original = new Error("async original");
      throw original;
    },
  });
  await assert.rejects(fiber.ready, (error) => {
    assert.equal(error, original);
    assert.equal(error.rollbackErrors.length, 1);
    assert.match(error.rollbackErrors[0].message, /async disposer boom/);
    return true;
  });
  assert.deepEqual(order, ["second", "first"]);
  assert.equal(ctx.has("svc.z"), false);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("async apply rejection disposes child fibers before parent disposers", async () => {
  const ctx = createContext();
  const order = [];
  let childFiber;
  let childHits = 0;
  const fiber = ctx.plugin({
    name: "parent",
    async apply(c) {
      c.effect(() => () => order.push("parent"));
      childFiber = c.plugin({
        name: "child",
        apply(cc) {
          cc.provide("child.svc", 1);
          cc.on("child.evt", () => {
            childHits += 1;
          });
          return () => order.push("child");
        },
      });
      await Promise.resolve();
      throw new Error("parent failed");
    },
  });
  await assert.rejects(fiber.ready, /parent failed/);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(childFiber.state, "DISPOSED");
  assert.deepEqual(order, ["child", "parent"]);
  assert.equal(ctx.has("child.svc"), false);
  ctx.emit("child.evt");
  assert.equal(childHits, 0);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("sync apply throw also disposes child fibers", async () => {
  const ctx = createContext();
  const order = [];
  let childFiber;
  assert.throws(
    () =>
      ctx.plugin({
        name: "parent-sync",
        apply(c) {
          c.effect(() => () => order.push("parent"));
          childFiber = c.plugin({
            name: "child-sync",
            apply(cc) {
              cc.provide("child.svc.sync", 1);
              return () => order.push("child");
            },
          });
          throw new Error("parent sync failed");
        },
      }),
    /parent sync failed/,
  );
  assert.equal(childFiber.state, "DISPOSED");
  assert.deepEqual(order, ["child", "parent"]);
  assert.equal(ctx.has("child.svc.sync"), false);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("duplicate provide failure rolls back earlier services and listeners", async () => {
  const ctx = createContext();
  ctx.provide("dup", 1);
  let hits = 0;
  assert.throws(
    () =>
      ctx.plugin({
        name: "dup-fail",
        apply(c) {
          c.provide("temp.svc", 2);
          c.on("dup.evt", () => {
            hits += 1;
          });
          c.provide("dup", 3);
        },
      }),
    /already provided/,
  );
  assert.equal(ctx.has("temp.svc"), false);
  assert.equal(ctx.has("dup"), true);
  assert.equal(ctx.get("dup"), 1);
  ctx.emit("dup.evt");
  assert.equal(hits, 0);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("mixed normal and failed fibers keep the active fiber intact", async () => {
  const ctx = createContext();
  let goodHits = 0;
  const good = ctx.plugin({
    name: "good",
    apply(c) {
      c.provide("good.svc", 1);
      c.on("ping", () => {
        goodHits += 1;
      });
      return () => {
        goodHits = -1;
      };
    },
  });
  assert.throws(
    () =>
      ctx.plugin({
        name: "bad",
        apply(c) {
          c.provide("bad.svc", 1);
          c.on("ping", () => {
            goodHits += 100;
          });
          throw new Error("bad fiber");
        },
      }),
    /bad fiber/,
  );
  assert.equal(ctx.fibers.length, 1);
  assert.equal(good.state, "ACTIVE");
  assert.equal(ctx.has("good.svc"), true);
  assert.equal(ctx.has("bad.svc"), false);
  ctx.emit("ping");
  assert.equal(goodHits, 1);
  await good.dispose();
  assert.equal(goodHits, -1);
  assert.equal(ctx.has("good.svc"), false);
  await ctx.dispose();
});

test("pending fiber activation failure uses the same rollback path", async () => {
  const ctx = createContext();
  let hits = 0;
  const fiber = ctx.plugin({
    name: "pending-bad",
    inject: ["dep"],
    apply(c) {
      c.provide("pending.svc", 1);
      c.on("pending.evt", () => {
        hits += 1;
      });
      throw new Error("pending boom");
    },
  });
  assert.equal(fiber.state, "PENDING");
  assert.throws(() => ctx.provide("dep", 1), /pending boom/);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("pending.svc"), false);
  assert.equal(ctx.has("dep"), true);
  assert.equal(ctx.fibers.length, 0);
  ctx.emit("pending.evt");
  assert.equal(hits, 0);
  await assert.rejects(fiber.ready, /pending boom/);
  await ctx.dispose();
});

test("ready resolves on sync and async success", async () => {
  const ctx = createContext();
  const syncFiber = ctx.plugin({ name: "sync-ok", apply() {} });
  assert.equal(syncFiber.state, "ACTIVE");
  await syncFiber.ready;
  let release;
  const asyncFiber = ctx.plugin({
    name: "async-ok",
    async apply(c) {
      c.provide("async.svc", 1);
      await new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  assert.equal(asyncFiber.state, "LOADING");
  const stateAfterReady = asyncFiber.ready.then(() => asyncFiber.state);
  release();
  assert.equal(await stateAfterReady, "ACTIVE");
  assert.equal(ctx.has("async.svc"), true);
  await ctx.dispose();
});

test("consumer activation failure during provide rolls back the providing service and fiber", async () => {
  const ctx = createContext();
  const order = [];
  const consumer = ctx.plugin({
    name: "consumer",
    inject: ["up"],
    apply(c) {
      c.provide("consumer.svc", 1);
      c.on("evt", () => order.push("listener"));
      c.effect(() => () => order.push("cleanup"));
      throw new Error("consumer boom");
    },
  });
  assert.equal(consumer.state, "PENDING");
  let caught;
  try {
    ctx.plugin({
      name: "provider",
      apply(c) {
        c.provide("up", 42);
        throw new Error("provider boom");
      },
    });
    assert.fail("expected provider install to throw");
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /consumer boom/);
  assert.equal(consumer.state, "DISPOSED");
  assert.equal(ctx.fibers.length, 0);
  assert.equal(ctx.has("up"), false);
  assert.equal(ctx.get("up"), undefined);
  ctx.emit("evt");
  assert.deepEqual(order, ["cleanup"]);
  await assert.rejects(consumer.ready, /consumer boom/);
  await ctx.dispose();
});

test("pending fiber activated by nested activation is not started twice", async () => {
  const ctx = createContext();
  let xStarts = 0;
  const y = ctx.plugin({
    name: "y",
    inject: ["a"],
    apply(c) {
      c.provide("b", 1);
    },
  });
  const x = ctx.plugin({
    name: "x",
    inject: ["a", "b"],
    apply() {
      xStarts += 1;
    },
  });
  assert.equal(y.state, "PENDING");
  assert.equal(x.state, "PENDING");
  ctx.provide("a", 1);
  assert.equal(y.state, "ACTIVE");
  assert.equal(x.state, "ACTIVE");
  assert.equal(xStarts, 1);
  await ctx.dispose();
});

test("dispose during async apply blocks late registration and rejects ready", async () => {
  const ctx = createContext();
  const order = [];
  const rejections = [];
  const onUnhandled = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const fiber = ctx.plugin({
      name: "late",
      async apply(c) {
        await gate;
        c.provide("late.svc", 123);
        c.on("evt", () => order.push("listener"));
        c.effect(() => () => order.push("effect-cleanup"));
      },
    });
    assert.equal(fiber.state, "LOADING");
    await fiber.dispose();
    assert.equal(fiber.state, "DISPOSED");
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(ctx.has("late.svc"), false);
    ctx.emit("evt");
    assert.deepEqual(order, []);
    assert.equal(rejections.length, 0);
    await assert.rejects(fiber.ready, /disposed/);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  await ctx.dispose();
});

test("async apply completing after dispose releases its cleanup and rejects ready", async () => {
  const ctx = createContext();
  const order = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const fiber = ctx.plugin({
    name: "late-cleanup",
    async apply() {
      await gate;
      return () => order.push("apply-cleanup");
    },
  });
  assert.equal(fiber.state, "LOADING");
  await fiber.dispose();
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ["apply-cleanup"]);
  await assert.rejects(fiber.ready, /disposed/);
  await ctx.dispose();
});

test("disposing a pending fiber settles ready instead of hanging", async () => {
  const ctx = createContext();
  const fiber = ctx.plugin({ name: "waiter", inject: ["never-provided"], apply() {} });
  assert.equal(fiber.state, "PENDING");
  await fiber.dispose();
  const outcome = await Promise.race([
    fiber.ready.then(
      () => "resolved",
      (error) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
    ),
    new Promise((resolve) => setTimeout(() => resolve("hung"), 50)),
  ]);
  assert.match(outcome, /^rejected: .*disposed/);
  assert.equal(ctx.has("never-provided"), false);
  await ctx.dispose();
});

test("repeat install after failed install succeeds without dirty state", async () => {
  const ctx = createContext();
  assert.throws(
    () =>
      ctx.plugin({
        name: "bad",
        apply(c) {
          c.provide("svc", 1);
          c.on("evt", () => {});
          throw new Error("boom");
        },
      }),
    /boom/,
  );
  assert.equal(ctx.has("svc"), false);
  assert.equal(ctx.fibers.length, 0);
  const good = ctx.plugin({
    name: "good",
    apply(c) {
      c.provide("svc", 2);
    },
  });
  assert.equal(good.state, "ACTIVE");
  assert.equal(ctx.get("svc"), 2);
  let hits = 0;
  ctx.plugin({
    name: "second",
    apply(c) {
      c.on("evt", () => {
        hits += 1;
      });
    },
  });
  ctx.emit("evt");
  assert.equal(hits, 1);
  await ctx.dispose();
});
