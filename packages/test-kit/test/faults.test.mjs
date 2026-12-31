// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  createDeferred,
  createFaultyKv,
  createPartialInstallModule,
  createTestHost,
  neverSettles,
} from "../src/index.ts";

test("faulty KV fails get/set/list on demand, records calls and recovers", async () => {
  const kv = createFaultyKv({ fail: { set: true } });
  await assert.rejects(
    () => kv.set("ns", "k", "v"),
    (error) => error.code === "ROOST-E-FAULT-001" && /injected failure \(set\)/.test(error.message),
  );
  assert.deepEqual(kv.calls, [{ op: "set", namespace: "ns", key: "k", failed: true }]);
  assert.equal(await kv.get("ns", "k"), undefined);

  kv.recover();
  await kv.set("ns", "k", "v");
  await kv.set("ns", "k2", "v2");
  await kv.set("other", "k", "o");
  assert.equal(await kv.get("ns", "k"), "v");
  assert.deepEqual(await kv.list("ns", "k"), [
    { key: "k", value: "v" },
    { key: "k2", value: "v2" },
  ]);
  assert.deepEqual(await kv.list("ns"), [
    { key: "k", value: "v" },
    { key: "k2", value: "v2" },
  ]);

  kv.fail("get", true);
  await assert.rejects(() => kv.get("ns", "k"), /\(get\)/);
  kv.recover("get");
  assert.equal(await kv.get("ns", "k"), "v");
  kv.fail("list", true);
  await assert.rejects(() => kv.list("ns"), /\(list\)/);
  kv.recover("list");
  assert.equal((await kv.list("ns")).length, 2);

  kv.fail("set", true);
  await assert.rejects(() => kv.set("ns", "k", "mutated"), /\(set\)/);
  kv.recover();
  assert.equal(await kv.get("ns", "k"), "v");
  assert.equal(kv.calls.some((call) => call.op === "get" && call.failed), true);
  assert.equal(kv.calls.some((call) => call.op === "list" && call.failed), true);
});

test("faulty KV supports ordered failure by call index", async () => {
  const kv = createFaultyKv({ fail: { get: 2 } });
  await kv.set("ns", "k", "v");
  assert.equal(await kv.get("ns", "k"), "v");
  await assert.rejects(() => kv.get("ns", "k"), /\(get\)/);
  assert.equal(await kv.get("ns", "k"), "v");
  const getCalls = kv.calls.filter((call) => call.op === "get");
  assert.deepEqual(
    getCalls.map((call) => call.failed),
    [false, true, false],
  );
});

test("deferred settles manually and neverSettles stays pending without hanging", async () => {
  const deferred = createDeferred();
  assert.equal(deferred.settled, false);
  let resolved = false;
  deferred.promise.then(() => {
    resolved = true;
  });
  await Promise.resolve();
  assert.equal(resolved, false);
  deferred.resolve();
  assert.equal(deferred.settled, true);
  assert.equal(await deferred.promise, undefined);

  const rejected = createDeferred();
  rejected.reject(new Error("manual reject"));
  await assert.rejects(rejected.promise, /manual reject/);
  assert.equal(rejected.settled, true);

  const pending = neverSettles();
  const winner = await Promise.race([
    pending.then(() => "settled"),
    Promise.resolve("still-pending"),
  ]);
  assert.equal(winner, "still-pending");
});

test("partial install module fails at a chosen step and kernel rolls back executed steps", async () => {
  const partial = createPartialInstallModule({ name: "p", failAt: 2 });
  const host = createTestHost();
  assert.throws(() => host.load(partial.module), /partial-install: p failed at step 2 \(on\)/);
  assert.deepEqual(partial.executed, ["provide"]);
  assert.deepEqual(partial.cleaned, ["provide"]);
  assert.equal(host.ctx.has("partial.p.1@1"), false);
  assert.equal(host.ctx.fibers.length, 0);
  host.ctx.emit("partial.p.provide");
  assert.deepEqual(partial.hits, []);
  await host.dispose();
});

test("partial install failure after all steps rolls back in reverse order", async () => {
  const partial = createPartialInstallModule({ name: "p2", failAt: 4 });
  const host = createTestHost();
  assert.throws(() => host.load(partial.module), /partial-install: p2 failed after step 3/);
  assert.deepEqual(partial.executed, ["provide", "on", "effect"]);
  assert.deepEqual(partial.cleaned, ["effect", "on", "provide"]);
  assert.equal(host.ctx.has("partial.p2.1@1"), false);
  assert.equal(host.ctx.has("partial.p2.3@1"), false);
  assert.equal(host.ctx.fibers.length, 0);
  host.ctx.emit("partial.p2.on");
  assert.deepEqual(partial.hits, []);
  await host.dispose();
});

test("partial install module succeeds without failure and cleans up on dispose", async () => {
  const partial = createPartialInstallModule({ name: "ok" });
  const host = createTestHost();
  host.load(partial.module);
  assert.deepEqual(partial.executed, ["provide", "on", "effect"]);
  assert.equal(host.ctx.has("partial.ok.1@1"), true);
  host.ctx.emit("partial.ok.on");
  assert.deepEqual(partial.hits, ["on"]);
  assert.deepEqual(partial.cleaned, []);
  await host.dispose();
  assert.deepEqual(partial.cleaned, ["module", "effect", "on", "provide"]);
  assert.equal(host.ctx.has("partial.ok.1@1"), false);
});
