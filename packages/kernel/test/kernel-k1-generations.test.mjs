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

test("k1: sibling consumer sync failure revokes the whole preparation batch", async () => {
  const ctx = createContext();
  const first = ctx.plugin({
    name: "k1.sib.first",
    inject: ["k1.a"],
    apply() {
      throw new Error("first boom");
    },
  });
  const second = ctx.plugin({
    name: "k1.sib.second",
    inject: ["k1.a"],
    apply(c) {
      c.provide("k1.sib.svc", 1);
    },
  });
  assert.equal(first.state, "PENDING");
  assert.equal(second.state, "PENDING");
  assert.throws(() => ctx.provide("k1.a", 1), /first boom/);
  assert.equal(first.state, "DISPOSED");
  assert.equal(second.state, "DISPOSED");
  assert.equal(ctx.has("k1.sib.svc"), false);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("k1: async cross-batch failure spares committed modules", async () => {
  const ctx = createContext();
  let hits = 0;
  const stable = ctx.plugin({
    name: "k1.stable",
    apply(c) {
      c.provide("k1.stable.svc", 1);
      c.on("k1.ping", () => {
        hits += 1;
      });
    },
  });
  const gate = deferred();
  const doomed = ctx.plugin({
    name: "k1.doomed",
    async apply(c) {
      c.provide("k1.doomed.svc", 1);
      c.on("k1.ping", () => {
        hits += 100;
      });
      await gate.gate;
      throw new Error("doomed boom");
    },
  });
  assert.equal(stable.state, "ACTIVE");
  assert.equal(doomed.state, "LOADING");
  gate.release();
  await assert.rejects(doomed.ready, /doomed boom/);
  assert.equal(stable.state, "ACTIVE");
  assert.equal(ctx.has("k1.stable.svc"), true);
  assert.equal(ctx.has("k1.doomed.svc"), false);
  ctx.emit("k1.ping");
  assert.equal(hits, 1);
  await ctx.dispose();
});

test("k1: self-dependency between inject and provides is rejected", async () => {
  const ctx = createContext();
  assert.throws(
    () =>
      ctx.plugin({
        name: "k1.selfdep",
        inject: ["k1.selfdep.svc"],
        provides: ["k1.selfdep.svc"],
        apply() {},
      }),
    /dependency cycle/,
  );
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("k1: declared hard dependency cycle between pending modules is rejected", async () => {
  const ctx = createContext();
  ctx.plugin({
    name: "k1.cy.a",
    inject: ["k1.cy.b"],
    provides: ["k1.cy.a"],
    apply() {},
  });
  assert.throws(
    () =>
      ctx.plugin({
        name: "k1.cy.b",
        inject: ["k1.cy.a"],
        provides: ["k1.cy.b"],
        apply() {},
      }),
    /dependency cycle.*k1\.cy/,
  );
  assert.equal(ctx.fibers.length, 1);
  await ctx.dispose();
});

test("k1: commit-time activation failure rolls back the whole generation", async () => {
  const ctx = createContext();
  const gate = deferred();
  const provider = ctx.plugin({
    name: "k1.cc.provider",
    async apply(c) {
      c.provide("k1.cc.up", 1);
      await gate.gate;
    },
  });
  const consumer = ctx.plugin({
    name: "k1.cc.consumer",
    inject: ["k1.cc.up"],
    apply() {
      throw new Error("cascade boom");
    },
  });
  assert.equal(consumer.state, "PENDING");
  gate.release();
  await assert.rejects(provider.ready, /cascade boom/);
  assert.equal(provider.state, "DISPOSED");
  assert.equal(consumer.state, "DISPOSED");
  assert.equal(ctx.has("k1.cc.up"), false);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("k1: chained generations commit in activation order after the root commits", async () => {
  const ctx = createContext();
  const order = [];
  const gate = deferred();
  const root = ctx.plugin({
    name: "k1.chain.root",
    async apply(c) {
      c.provide("k1.chain.a", 1);
      await gate.gate;
    },
  });
  const mid = ctx.plugin({
    name: "k1.chain.mid",
    inject: ["k1.chain.a"],
    apply(c) {
      order.push("mid-apply");
      c.provide("k1.chain.b", 2);
    },
  });
  const leaf = ctx.plugin({
    name: "k1.chain.leaf",
    inject: ["k1.chain.b"],
    apply(c) {
      order.push("leaf-apply");
      c.provide("k1.chain.c", 3);
    },
  });
  assert.equal(mid.state, "PENDING");
  assert.equal(leaf.state, "PENDING");
  assert.equal(ctx.has("k1.chain.a"), false);
  gate.release();
  await root.ready;
  await mid.ready;
  await leaf.ready;
  assert.deepEqual(order, ["mid-apply", "leaf-apply"]);
  assert.equal(ctx.get("k1.chain.a"), 1);
  assert.equal(ctx.get("k1.chain.b"), 2);
  assert.equal(ctx.get("k1.chain.c"), 3);
  assert.equal(ctx.fibers.length, 3);
  await ctx.dispose();
});

test("k1: generation abort rejects unsettled members and ignores their late settle", async () => {
  const ctx = createContext();
  const rejections = [];
  const onUnhandled = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const rootGate = deferred();
    const memberGate = deferred();
    let memberCleanup = 0;
    let memberFiber;
    const root = ctx.plugin({
      name: "k1.abort.root",
      async apply(c) {
        c.provide("k1.abort.a", 1);
        memberFiber = c.plugin({
          name: "k1.abort.member",
          inject: ["k1.abort.a"],
          async apply(cc) {
            cc.provide("k1.abort.b", 2);
            const leaf = cc.plugin({ name: "k1.abort.leaf", inject: ["k1.abort.b"], apply() {} });
            assert.equal(leaf.state, "LOADING");
            await memberGate.gate;
            return () => {
              memberCleanup += 1;
            };
          },
        });
        assert.equal(memberFiber.state, "LOADING");
        await rootGate.gate;
        throw new Error("root boom");
      },
    });
    assert.equal(memberFiber.state, "LOADING");
    rootGate.release();
    await assert.rejects(root.ready, /root boom/);
    assert.equal(memberFiber.state, "DISPOSED");
    assert.equal(ctx.has("k1.abort.a"), false);
    assert.equal(ctx.has("k1.abort.b"), false);
    assert.equal(ctx.fibers.length, 0);
    await assert.rejects(memberFiber.ready, /root boom/);
    memberGate.release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(memberCleanup, 1);
    assert.equal(rejections.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  await ctx.dispose();
});

test("k1: duplicate staged service name within a batch fails closed", async () => {
  const ctx = createContext();
  const first = ctx.plugin({
    name: "k1.dup.first",
    inject: ["k1.dup.dep"],
    apply(c) {
      c.provide("k1.dup.svc", "first");
    },
  });
  const second = ctx.plugin({
    name: "k1.dup.second",
    inject: ["k1.dup.dep"],
    apply(c) {
      c.provide("k1.dup.svc", "second");
    },
  });
  assert.throws(() => ctx.provide("k1.dup.dep", 1), /already provided/);
  assert.equal(first.state, "DISPOSED");
  assert.equal(second.state, "DISPOSED");
  assert.equal(ctx.has("k1.dup.svc"), false);
  assert.equal(ctx.has("k1.dup.dep"), true);
  assert.equal(ctx.fibers.length, 0);
  await ctx.dispose();
});

test("k1: commit-time clash with an externally committed name rolls the generation back", async () => {
  const ctx = createContext();
  const gate = deferred();
  const provider = ctx.plugin({
    name: "k1.clash.provider",
    async apply(c) {
      c.provide("k1.clash.svc", "staged");
      await gate.gate;
    },
  });
  ctx.provide("k1.clash.svc", "external");
  assert.equal(ctx.get("k1.clash.svc"), "external");
  gate.release();
  await assert.rejects(provider.ready, /already provided/);
  assert.equal(provider.state, "DISPOSED");
  assert.equal(ctx.get("k1.clash.svc"), "external");
  await ctx.dispose();
});
