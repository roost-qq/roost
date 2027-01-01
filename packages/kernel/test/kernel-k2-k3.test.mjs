// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createContext } from "../src/index.ts";

test("fiber dispose continues cleanup after first cleanup throws and leaves no residue", async () => {
  const ctx = createContext();
  const order = [];
  let hits = 0;
  const cleanupError = new Error("first cleanup boom");
  const fiber = ctx.plugin({
    name: "k2-first-throw",
    apply(c) {
      c.provide("k2.svc", 1);
      c.on("k2.evt", () => {
        hits += 1;
      });
      c.effect(() => () => order.push("effect"));
      return () => {
        order.push("returned");
        throw cleanupError;
      };
    },
  });
  assert.equal(fiber.state, "ACTIVE");
  await assert.rejects(fiber.dispose(), (error) => error === cleanupError);
  assert.deepEqual(order, ["returned", "effect"]);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k2.svc"), false);
  assert.equal(ctx.fibers.length, 0);
  ctx.emit("k2.evt");
  assert.equal(hits, 0);
  await ctx.dispose();
});

test("fiber dispose aggregates multiple cleanup errors and keeps every original value", async () => {
  const ctx = createContext();
  const order = [];
  const first = new Error("cleanup one");
  const second = "cleanup two";
  const fiber = ctx.plugin({
    name: "k2-multi-throw",
    apply(c) {
      c.provide("k2.multi.svc", 1);
      c.effect(() => () => {
        order.push("one");
        throw first;
      });
      c.effect(() => () => {
        order.push("two");
        throw second;
      });
    },
  });
  let caught;
  try {
    await fiber.dispose();
    assert.fail("expected dispose to reject");
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AggregateError);
  assert.match(caught.message, /2 cleanup errors while disposing fiber "k2-multi-throw"/);
  assert.deepEqual(caught.errors, [second, first]);
  assert.deepEqual(order, ["two", "one"]);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k2.multi.svc"), false);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("concurrent and repeated fiber dispose share one promise and run cleanup once", async () => {
  const ctx = createContext();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let cleanups = 0;
  let settled = false;
  const fiber = ctx.plugin({
    name: "k2-slow-unload",
    apply(c) {
      c.provide("k2.slow.svc", 1);
      c.effect(() => async () => {
        cleanups += 1;
        await gate;
      });
    },
  });
  const first = fiber.dispose();
  const second = fiber.dispose();
  assert.equal(first, second);
  first.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, "repeated dispose must not resolve before unload finishes");
  assert.equal(fiber.state, "UNLOADING");
  assert.equal(ctx.has("k2.slow.svc"), true);
  release();
  await first;
  assert.equal(settled, true);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k2.slow.svc"), false);
  assert.equal(cleanups, 1);
  const third = fiber.dispose();
  assert.equal(third, first);
  await third;
  assert.equal(cleanups, 1);
  await ctx.dispose();
});

test("failed fiber dispose is sticky: repeated calls return the same rejected promise", async () => {
  const ctx = createContext();
  let cleanups = 0;
  const cleanupError = new Error("sticky cleanup boom");
  const fiber = ctx.plugin({
    name: "k2-sticky-failure",
    apply(c) {
      c.provide("k2.sticky.svc", 1);
      c.effect(() => () => {
        cleanups += 1;
        throw cleanupError;
      });
    },
  });
  const first = fiber.dispose();
  const second = fiber.dispose();
  assert.equal(first, second);
  await assert.rejects(first, (error) => error === cleanupError);
  await assert.rejects(second, (error) => error === cleanupError);
  assert.equal(cleanups, 1);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k2.sticky.svc"), false);
  const third = fiber.dispose();
  assert.equal(third, first);
  await assert.rejects(third, (error) => error === cleanupError);
  assert.equal(cleanups, 1);
  await ctx.dispose();
});

test("parent dispose still runs all child and parent cleanups when one child fails", async () => {
  const ctx = createContext();
  const order = [];
  let hits = 0;
  const childError = new Error("child cleanup boom");
  let childA;
  let childB;
  const parent = ctx.plugin({
    name: "k2-parent",
    apply(c) {
      c.provide("k2.parent.svc", 1);
      c.on("k2.parent.evt", () => {
        hits += 1;
      });
      childA = c.plugin({
        name: "k2-child-a",
        apply(cc) {
          cc.provide("k2.child.a.svc", 1);
          cc.on("k2.parent.evt", () => {
            hits += 1;
          });
          return () => {
            order.push("child-a");
            throw childError;
          };
        },
      });
      childB = c.plugin({
        name: "k2-child-b",
        apply(cc) {
          cc.provide("k2.child.b.svc", 1);
          return () => order.push("child-b");
        },
      });
      return () => order.push("parent");
    },
  });
  await assert.rejects(parent.dispose(), (error) => error === childError);
  assert.deepEqual(order, ["child-b", "child-a", "parent"]);
  assert.equal(parent.state, "DISPOSED");
  assert.equal(childA.state, "DISPOSED");
  assert.equal(childB.state, "DISPOSED");
  assert.equal(ctx.has("k2.parent.svc"), false);
  assert.equal(ctx.has("k2.child.a.svc"), false);
  assert.equal(ctx.has("k2.child.b.svc"), false);
  assert.equal(ctx.fibers.length, 0);
  ctx.emit("k2.parent.evt");
  assert.equal(hits, 0);
  await ctx.dispose();
});

test("ctx.dispose aggregates fiber and context cleanup errors and clears the registry", async () => {
  const ctx = createContext();
  const order = [];
  const fiberError = new Error("ctx fiber cleanup boom");
  const rootError = new Error("ctx root cleanup boom");
  let hits = 0;
  const first = ctx.plugin({
    name: "k2-ctx-first",
    apply(c) {
      c.provide("k2.ctx.first.svc", 1);
      c.on("k2.ctx.evt", () => {
        hits += 1;
      });
      c.effect(() => () => {
        order.push("fiber-error");
        throw fiberError;
      });
    },
  });
  const second = ctx.plugin({
    name: "k2-ctx-second",
    apply(c) {
      c.provide("k2.ctx.second.svc", 1);
      c.effect(() => () => order.push("fiber-ok"));
    },
  });
  ctx.provide("k2.ctx.root.svc", 1);
  ctx.on("k2.ctx.evt", () => {
    hits += 1;
  });
  ctx.effect(() => () => {
    order.push("root-error");
    throw rootError;
  });
  const disposing = ctx.dispose();
  const repeated = ctx.dispose();
  assert.equal(disposing, repeated);
  let caught;
  try {
    await disposing;
    assert.fail("expected ctx.dispose to reject");
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AggregateError);
  assert.match(caught.message, /2 cleanup errors while disposing context/);
  assert.deepEqual(caught.errors, [fiberError, rootError]);
  assert.deepEqual(order, ["fiber-error", "fiber-ok", "root-error"]);
  assert.equal(first.state, "DISPOSED");
  assert.equal(second.state, "DISPOSED");
  assert.equal(ctx.fibers.length, 0);
  assert.equal(ctx.has("k2.ctx.first.svc"), false);
  assert.equal(ctx.has("k2.ctx.second.svc"), false);
  assert.equal(ctx.has("k2.ctx.root.svc"), false);
  ctx.emit("k2.ctx.evt");
  assert.equal(hits, 0);
  await assert.rejects(repeated, (error) => error === caught);
});

test("ctx.dispose is single-flight and waits for an in-flight fiber unload", async () => {
  const ctx = createContext();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let cleanups = 0;
  let settled = false;
  const fiber = ctx.plugin({
    name: "k2-ctx-slow",
    apply(c) {
      c.provide("k2.ctx.slow.svc", 1);
      c.effect(() => async () => {
        cleanups += 1;
        await gate;
      });
    },
  });
  const first = ctx.dispose();
  const second = ctx.dispose();
  assert.equal(first, second);
  first.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(fiber.state, "UNLOADING");
  release();
  await first;
  assert.equal(settled, true);
  assert.equal(cleanups, 1);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k2.ctx.slow.svc"), false);
  await second;
});

test("disposing an active fiber keeps ready resolved even when cleanup rejects", async () => {
  const ctx = createContext();
  const cleanupError = new Error("active cleanup boom");
  const fiber = ctx.plugin({
    name: "k2-ready-active",
    apply(c) {
      c.effect(() => () => {
        throw cleanupError;
      });
    },
  });
  await fiber.ready;
  await assert.rejects(fiber.dispose(), (error) => error === cleanupError);
  assert.equal(fiber.state, "DISPOSED");
  await fiber.ready;
  await ctx.dispose();
});

test("disposing a loading fiber rejects ready immediately and still runs registered cleanups", async () => {
  const ctx = createContext();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const cleanupError = new Error("loading cleanup boom");
  const fiber = ctx.plugin({
    name: "k2-ready-loading",
    async apply(c) {
      c.provide("k2.loading.svc", 1);
      c.effect(() => () => {
        throw cleanupError;
      });
      await gate;
    },
  });
  assert.equal(fiber.state, "LOADING");
  const disposal = fiber.dispose();
  const readyOutcome = await Promise.race([
    fiber.ready.then(
      () => "resolved",
      (error) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
    ),
    new Promise((resolve) => setTimeout(() => resolve("hung"), 50)),
  ]);
  assert.match(readyOutcome, /^rejected: .*disposed before ready/);
  await assert.rejects(disposal, (error) => error === cleanupError);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k2.loading.svc"), false);
  release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await ctx.dispose();
});

test("sync apply rollback collects multiple disposer errors and attaches them to the apply error", async () => {
  const ctx = createContext();
  const order = [];
  const firstError = new Error("sync rollback one");
  const secondError = new Error("sync rollback two");
  let original;
  try {
    ctx.plugin({
      name: "k2-sync-multi-broken",
      apply(c) {
        c.provide("k2.sync.multi.svc", 1);
        c.on("k2.sync.multi.evt", () => order.push("listener"));
        c.effect(() => () => {
          order.push("one");
          throw firstError;
        });
        c.effect(() => () => {
          order.push("two");
          throw secondError;
        });
        original = new Error("sync multi original");
        throw original;
      },
    });
    assert.fail("expected plugin to throw");
  } catch (error) {
    assert.equal(error, original);
    assert.deepEqual(error.rollbackErrors, [secondError, firstError]);
  }
  assert.deepEqual(order, ["two", "one"]);
  assert.equal(ctx.has("k2.sync.multi.svc"), false);
  assert.equal(ctx.fibers.length, 0);
  ctx.emit("k2.sync.multi.evt");
  assert.deepEqual(order, ["two", "one"]);
  await ctx.dispose();
});

test("async apply rollback runs all async disposers when several reject", async () => {
  const ctx = createContext();
  const order = [];
  const firstError = new Error("async rollback one");
  const secondError = new Error("async rollback two");
  let original;
  const fiber = ctx.plugin({
    name: "k2-async-multi-broken",
    async apply(c) {
      c.provide("k2.async.multi.svc", 1);
      c.effect(() => async () => {
        await Promise.resolve();
        order.push("one");
        throw firstError;
      });
      c.effect(() => async () => {
        await Promise.resolve();
        order.push("two");
        throw secondError;
      });
      await Promise.resolve();
      original = new Error("async multi original");
      throw original;
    },
  });
  await assert.rejects(fiber.ready, (error) => {
    assert.equal(error, original);
    assert.equal(error.rollbackErrors.length, 2);
    assert.equal(error.rollbackErrors[0], secondError);
    assert.equal(error.rollbackErrors[1], firstError);
    return true;
  });
  assert.deepEqual(order, ["two", "one"]);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k2.async.multi.svc"), false);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("cleanup re-entering dispose does not run cleanups twice or deadlock", async () => {
  const ctx = createContext();
  let fiber;
  let cleanups = 0;
  let reentrant;
  fiber = ctx.plugin({
    name: "k2-reentrant",
    apply(c) {
      c.provide("k2.reentrant.svc", 1);
      c.effect(() => () => {
        cleanups += 1;
        reentrant = fiber.dispose();
      });
    },
  });
  await fiber.dispose();
  assert.equal(cleanups, 1);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k2.reentrant.svc"), false);
  assert.equal(reentrant, fiber.dispose());
  await reentrant;
  assert.equal(cleanups, 1);
  await ctx.dispose();
});

test("provide disposer is bound to its registration token and cannot remove a re-provided same object", async () => {
  const ctx = createContext();
  const shared = { ok: true };
  const removeFirst = ctx.provide("k3.svc", shared);
  assert.equal(ctx.get("k3.svc"), shared);
  assert.equal(ctx.has("k3.svc"), true);
  removeFirst();
  assert.equal(ctx.has("k3.svc"), false);
  assert.equal(ctx.get("k3.svc"), undefined);
  const removeSecond = ctx.provide("k3.svc", shared);
  removeFirst();
  assert.equal(ctx.has("k3.svc"), true);
  assert.equal(ctx.get("k3.svc"), shared);
  removeFirst();
  assert.equal(ctx.get("k3.svc"), shared);
  removeSecond();
  assert.equal(ctx.has("k3.svc"), false);
  await ctx.dispose();
});

test("provide and effect disposers are idempotent and safe after context dispose", async () => {
  const ctx = createContext();
  const shared = { id: 1 };
  const remove = ctx.provide("k3.idempotent.svc", shared);
  remove();
  remove();
  assert.equal(ctx.has("k3.idempotent.svc"), false);
  const cleanupCalls = [];
  const offEffect = ctx.effect(() => () => cleanupCalls.push("effect"));
  offEffect();
  offEffect();
  assert.deepEqual(cleanupCalls, ["effect"]);
  const noopEffect = ctx.effect(() => {});
  noopEffect();
  noopEffect();
  const kept = ctx.provide("k3.kept.svc", shared);
  await ctx.dispose();
  assert.equal(ctx.has("k3.kept.svc"), false);
  remove();
  kept();
  offEffect();
  assert.deepEqual(cleanupCalls, ["effect"]);
});

test("listener disposer removes only its own registration instance", async () => {
  const ctx = createContext();
  let hits = 0;
  const handler = () => {
    hits += 1;
  };
  const offFirst = ctx.on("k3.evt", handler);
  const offSecond = ctx.on("k3.evt", handler);
  ctx.emit("k3.evt");
  assert.equal(hits, 2);
  offFirst();
  ctx.emit("k3.evt");
  assert.equal(hits, 3);
  offFirst();
  ctx.emit("k3.evt");
  assert.equal(hits, 4);
  offSecond();
  ctx.emit("k3.evt");
  assert.equal(hits, 4);
  await ctx.dispose();
});

test("old listener disposer cannot remove a re-registered same handler", async () => {
  const ctx = createContext();
  let hits = 0;
  const handler = () => {
    hits += 1;
  };
  const offFirst = ctx.on("k3.reregister.evt", handler);
  offFirst();
  const offSecond = ctx.on("k3.reregister.evt", handler);
  offFirst();
  ctx.emit("k3.reregister.evt");
  assert.equal(hits, 1);
  offSecond();
  ctx.emit("k3.reregister.evt");
  assert.equal(hits, 1);
  await ctx.dispose();
});

test("apply rollback disposers cannot clobber a later same-object service or listener", async () => {
  const ctx = createContext();
  const shared = { ok: true };
  let hits = 0;
  const handler = () => {
    hits += 1;
  };
  let oldRemove;
  let oldOff;
  const cleanupError = new Error("rollback cleanup boom");
  let original;
  try {
    ctx.plugin({
      name: "k3-rollback-broken",
      apply(c) {
        oldRemove = c.provide("k3.rollback.svc", shared);
        oldOff = c.on("k3.rollback.evt", handler);
        c.effect(() => () => {
          throw cleanupError;
        });
        original = new Error("k3 rollback original");
        throw original;
      },
    });
    assert.fail("expected plugin to throw");
  } catch (error) {
    assert.equal(error, original);
    assert.deepEqual(error.rollbackErrors, [cleanupError]);
  }
  assert.equal(ctx.has("k3.rollback.svc"), false);
  const removeNew = ctx.provide("k3.rollback.svc", shared);
  const offNew = ctx.on("k3.rollback.evt", handler);
  oldRemove();
  oldOff();
  assert.equal(ctx.has("k3.rollback.svc"), true);
  assert.equal(ctx.get("k3.rollback.svc"), shared);
  ctx.emit("k3.rollback.evt");
  assert.equal(hits, 1);
  removeNew();
  offNew();
  await ctx.dispose();
});

test("parent dispose old disposers have no side effects after root re-registration", async () => {
  const ctx = createContext();
  const shared = { ok: true };
  let hits = 0;
  const handler = () => {
    hits += 1;
  };
  let oldRemove;
  let oldOff;
  const parent = ctx.plugin({
    name: "k3-parent",
    apply(c) {
      c.plugin({
        name: "k3-child",
        apply(cc) {
          oldRemove = cc.provide("k3.parent.svc", shared);
          oldOff = cc.on("k3.parent.evt", handler);
        },
      });
    },
  });
  await parent.dispose();
  assert.equal(ctx.has("k3.parent.svc"), false);
  const removeNew = ctx.provide("k3.parent.svc", shared);
  const offNew = ctx.on("k3.parent.evt", handler);
  oldRemove();
  oldOff();
  assert.equal(ctx.has("k3.parent.svc"), true);
  assert.equal(ctx.get("k3.parent.svc"), shared);
  ctx.emit("k3.parent.evt");
  assert.equal(hits, 1);
  removeNew();
  offNew();
  await ctx.dispose();
});

test("fiber dispose called during ctx.dispose joins the in-flight unload", async () => {
  const ctx = createContext();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let cleanups = 0;
  const fiber = ctx.plugin({
    name: "k2-join",
    apply(c) {
      c.provide("k2.join.svc", 1);
      c.effect(() => async () => {
        cleanups += 1;
        await gate;
      });
    },
  });
  const contextDispose = ctx.dispose();
  let fiberSettled = false;
  const fiberDispose = fiber.dispose();
  fiberDispose.then(
    () => {
      fiberSettled = true;
    },
    () => {
      fiberSettled = true;
    },
  );
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(fiber.state, "UNLOADING");
  assert.equal(fiberSettled, false);
  release();
  await Promise.all([contextDispose, fiberDispose]);
  assert.equal(fiberSettled, true);
  assert.equal(cleanups, 1);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k2.join.svc"), false);
});

test("test-kit host dispose leaves no services or listeners behind", async () => {
  const { createTestHost } = await import("../../test-kit/src/index.ts");
  const host = createTestHost();
  let hits = 0;
  const fiber = host.load({
    name: "k2-host-stub",
    apply(c) {
      c.provide("k2.host.stub@1", { ok: true });
      c.on("message.received", () => {
        hits += 1;
      });
      c.effect(() => () => {});
    },
  });
  assert.equal(fiber.state, "ACTIVE");
  assert.equal(host.ctx.has("k2.host.stub@1"), true);
  host.emitMessage({ id: "m1" });
  assert.equal(hits, 1);
  await host.dispose();
  assert.equal(host.ctx.has("k2.host.stub@1"), false);
  assert.equal(host.ctx.get("k2.host.stub@1"), undefined);
  assert.equal(fiber.state, "DISPOSED");
  const eventsBefore = host.events.length;
  host.emitMessage({ id: "m2" });
  assert.equal(hits, 1);
  assert.equal(host.events.length, eventsBefore);
});

test("middle and last cleanup failures still run the remaining cleanups", async () => {
  const ctx = createContext();
  const order = [];
  const middleError = new Error("middle cleanup boom");
  const lastError = new Error("last cleanup boom");
  const fiber = ctx.plugin({
    name: "k2-middle-last",
    apply(c) {
      c.provide("k2.middle.last.svc", 1);
      c.effect(() => () => {
        order.push("last");
        throw lastError;
      });
      c.effect(() => () => {
        order.push("middle");
        throw middleError;
      });
      c.effect(() => () => order.push("first"));
    },
  });
  let caught;
  try {
    await fiber.dispose();
    assert.fail("expected dispose to reject");
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AggregateError);
  assert.deepEqual(caught.errors, [middleError, lastError]);
  assert.deepEqual(order, ["first", "middle", "last"]);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("k2.middle.last.svc"), false);
  await ctx.dispose();
});

test("async cleanup rejection during normal dispose is collected and reload works", async () => {
  const ctx = createContext();
  const order = [];
  const asyncError = new Error("async dispose cleanup boom");
  const shared = { ok: true };
  let oldRemove;
  const first = ctx.plugin({
    name: "k2-async-dispose-reject",
    apply(c) {
      oldRemove = c.provide("k2.reload.svc", shared);
      c.effect(() => async () => {
        await Promise.resolve();
        order.push("async-fail");
        throw asyncError;
      });
      c.effect(() => () => order.push("sync-ok"));
    },
  });
  await assert.rejects(first.dispose(), (error) => error === asyncError);
  assert.deepEqual(order, ["sync-ok", "async-fail"]);
  assert.equal(first.state, "DISPOSED");
  assert.equal(ctx.has("k2.reload.svc"), false);
  const second = ctx.plugin({
    name: "k2-reloaded",
    apply(c) {
      c.provide("k2.reload.svc", shared);
      c.on("k2.reload.evt", () => order.push("reloaded-listener"));
    },
  });
  assert.equal(second.state, "ACTIVE");
  oldRemove();
  assert.equal(ctx.get("k2.reload.svc"), shared);
  ctx.emit("k2.reload.evt");
  assert.deepEqual(order, ["sync-ok", "async-fail", "reloaded-listener"]);
  await second.dispose();
  assert.equal(ctx.has("k2.reload.svc"), false);
  await ctx.dispose();
});
