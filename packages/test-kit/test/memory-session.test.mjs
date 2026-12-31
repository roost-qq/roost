// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createMemorySessionService } from "../src/index.ts";

test("memory session append returns entries with fields, seq and isolates stored state from callers", async () => {
  let clock = 100;
  const service = createMemorySessionService({ now: () => clock });
  const meta = { tag: "first" };
  const created = await service.append("s1", { role: "user", content: "hello", meta, at: 55 });
  assert.equal(created.length, 1);
  assert.equal(created[0].role, "user");
  assert.equal(created[0].content, "hello");
  assert.equal(created[0].seq, 1);
  assert.equal(created[0].at, 55);
  assert.equal(typeof created[0].id, "string");

  clock = 120;
  meta.tag = "mutated-by-caller";
  created[0].meta.tag = "also-mutated";
  created[0].content = "corrupt";

  const history = await service.history("s1");
  assert.equal(history.length, 1);
  assert.equal(history[0].content, "hello");
  assert.equal(history[0].meta.tag, "first");

  const second = await service.append("s1", { role: "assistant", content: "world" });
  assert.equal(second[0].at, 120);
  assert.equal(second[0].seq, 2);
  assert.notEqual(second[0].id, created[0].id);
  assert.deepEqual(await service.append("s1", []), []);
});

test("memory session scopes, stats and reset match session-builtin resetCount row semantics", async () => {
  const service = createMemorySessionService();
  assert.deepEqual(await service.scopes(), []);
  assert.deepEqual(await service.stats("unknown"), {
    scopeId: "unknown",
    count: 0,
    firstAt: null,
    lastAt: null,
    resetCount: 0,
  });
  assert.deepEqual(await service.scopes(), []);

  await service.append("b-scope", { role: "user", content: "b1", at: 10 });
  await service.append("a-scope", { role: "user", content: "a1", at: 20 });
  assert.deepEqual(await service.scopes(), ["a-scope", "b-scope"]);

  await service.reset("unknown-reset");
  assert.deepEqual(await service.stats("unknown-reset"), {
    scopeId: "unknown-reset",
    count: 0,
    firstAt: null,
    lastAt: null,
    resetCount: 1,
  });
  assert.deepEqual(await service.scopes(), ["a-scope", "b-scope", "unknown-reset"]);

  await service.reset("a-scope");
  assert.equal((await service.stats("a-scope")).resetCount, 1);
  assert.equal((await service.stats("a-scope")).count, 0);
  assert.deepEqual(await service.history("a-scope"), []);
  assert.equal((await service.stats("b-scope")).count, 1);
  assert.equal((await service.stats("b-scope")).firstAt, 10);
  assert.equal((await service.stats("b-scope")).lastAt, 10);

  const afterReset = await service.append("a-scope", { role: "user", content: "again" });
  assert.equal(afterReset[0].seq, 1);
  assert.equal((await service.stats("a-scope")).resetCount, 1);
});

test("memory session history applies limit, merged window budgets, system rules and char budgets", async () => {
  const service = createMemorySessionService({ window: { maxMessages: 3, maxChars: 100 } });
  await service.append("win", [
    { role: "system", content: "sys" },
    { role: "user", content: "u1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "u2" },
    { role: "assistant", content: "a2" },
  ]);
  const contents = async (opts) => (await service.history("win", opts)).map((entry) => entry.content);
  assert.deepEqual(await contents({ limit: 2 }), ["u2", "a2"]);
  assert.deepEqual(await contents({ maxMessages: 10 }), ["sys", "a1", "u2", "a2"]);
  assert.deepEqual(await contents({ includeSystem: false }), ["a1", "u2", "a2"]);
  assert.deepEqual(await contents({ maxChars: 5, includeSystem: false }), ["u2", "a2"]);
  assert.deepEqual(await contents({ limit: 0 }), []);
  assert.deepEqual(await contents({ limit: -1 }), []);
  assert.deepEqual(await contents({ limit: Number.NaN }), []);
  assert.deepEqual(await contents({ limit: Number.POSITIVE_INFINITY }), ["sys", "a1", "u2", "a2"]);

  const zeroMsg = await service.history("win", { maxMessages: 0 });
  assert.deepEqual(zeroMsg.map((e) => e.content), ["sys"]);
  const zeroChars = await service.history("win", { maxChars: 0 });
  assert.deepEqual(zeroChars.map((e) => e.content), ["sys"]);

  const huge = createMemorySessionService();
  await huge.append("h", [{ role: "user", content: "1234567890" }]);
  assert.deepEqual((await huge.history("h", { maxChars: 3 })).map((e) => e.content), ["1234567890"]);
  await huge.append("h", [{ role: "user", content: "tiny" }]);
  assert.deepEqual((await huge.history("h", { maxChars: 4, maxMessages: 2 })).map((e) => e.content), ["tiny"]);

  const order = createMemorySessionService();
  await order.append("o", [{ role: "user", content: "u" }, { role: "system", content: "late-sys" }]);
  assert.deepEqual((await order.history("o")).map((e) => e.content), ["late-sys", "u"]);
  assert.deepEqual((await order.history("o", { includeSystem: false })).map((e) => e.content), ["u"]);
});

test("memory session concurrent appends and resets serialize per scope and reads await pending writes", async () => {
  const service = createMemorySessionService();
  const results = await Promise.all(
    Array.from({ length: 25 }, (_, index) => service.append("busy", { role: "user", content: `m${index}` })),
  );
  const seqs = results.map((entries) => entries[0].seq);
  assert.deepEqual([...seqs].sort((a, b) => a - b), Array.from({ length: 25 }, (_, i) => i + 1));
  const history = await service.history("busy");
  assert.equal(history.length, 25);
  assert.equal(history[24].seq, 25);

  const ordered = Promise.all([
    service.append("s", { role: "user", content: "before" }),
    service.reset("s"),
    service.append("s", { role: "user", content: "after" }),
  ]);
  const immediateRead = service.history("s");
  await ordered;
  const read = await immediateRead;
  assert.deepEqual(read.map((e) => e.content), ["after"]);
  assert.deepEqual(await service.stats("s"), {
    scopeId: "s",
    count: 1,
    firstAt: read[0].at,
    lastAt: read[0].at,
    resetCount: 1,
  });

  await Promise.all([
    service.append("other", { role: "user", content: "o1" }),
    service.append("other", { role: "user", content: "o2" }),
    service.append("busy", { role: "user", content: "m25" }),
  ]);
  assert.equal((await service.history("other")).length, 2);
  assert.equal((await service.history("busy")).length, 26);
});

test("memory session batch append validates all items and clones before committing (atomic rollback)", async () => {
  const service = createMemorySessionService();
  await service.append("s", { role: "user", content: "keep" });
  await assert.rejects(
    () => service.append("s", [
      { role: "user", content: "must-not-appear" },
      { role: "bogus", content: "bad-role" },
    ]),
    /memory-session: invalid role/,
  );
  await assert.rejects(
    () => service.append("s", [
      { role: "user", content: "must-not-appear-2" },
      { role: "user", content: 123 },
    ]),
    /content must be a string/,
  );
  const uncloneable = {};
  uncloneable.fn = () => 1;
  await assert.rejects(
    () => service.append("s", [
      { role: "user", content: "must-not-appear-3" },
      { role: "user", content: "fn-meta", meta: uncloneable },
    ]),
  );
  assert.deepEqual((await service.history("s")).map((e) => e.content), ["keep"]);
  assert.equal((await service.stats("s")).count, 1);

  await assert.rejects(() => service.append("", { role: "user", content: "x" }), /scopeId must be a non-empty string/);
  await assert.rejects(() => service.history(""), /scopeId must be a non-empty string/);
  await assert.rejects(() => service.reset(123), /scopeId must be a non-empty string/);
  await assert.rejects(() => service.stats(null), /scopeId must be a non-empty string/);
  await assert.rejects(() => service.append("s", null), /append input must be an object/);
});

test("memory session stats uses MIN/MAX at and scopes orders by UTF-8 binary collation like session-builtin", async () => {
  const service = createMemorySessionService();
  await service.append("order", [{ role: "user", content: "late", at: 500 }, { role: "user", content: "early", at: 100 }]);
  const st = await service.stats("order");
  assert.equal(st.firstAt, 100);
  assert.equal(st.lastAt, 500);
  await service.reset("order");
  const after = await service.stats("order");
  assert.equal(after.firstAt, null);
  assert.equal(after.lastAt, null);
  assert.equal(after.count, 0);

  const keys = ["\u{1F600}-emoji", "￿-bmp-max", "�", "10", "2", "Z", "a", "中"];
  for (const k of keys) await service.append(k, { role: "user", content: "x" });
  const scopes = await service.scopes();
  const expected = [...keys, "order"].sort((x, y) => Buffer.compare(Buffer.from(x, "utf8"), Buffer.from(y, "utf8")));
  assert.deepEqual(scopes, expected);
});

test("memory session close is idempotent, rejects later calls and drops queued writes not yet run", async () => {
  const service = createMemorySessionService();
  await service.append("s", { role: "user", content: "persisted" });
  const p1 = service.append("s", { role: "user", content: "queued-1" });
  const p2 = service.append("s", { role: "user", content: "queued-2" });
  const settled = Promise.allSettled([p1, p2]);
  await service.close();
  await service.close();
  const results = await settled;
  assert.ok(results.every((r) => r.status === "rejected" && /memory-session: service is closed/.test(r.reason.message)));

  await assert.rejects(() => service.append("s", { role: "user", content: "x" }), /memory-session: service is closed/);
  await assert.rejects(() => service.history("s"), /memory-session: service is closed/);
  await assert.rejects(() => service.reset("s"), /memory-session: service is closed/);
  await assert.rejects(() => service.scopes(), /memory-session: service is closed/);
  await assert.rejects(() => service.stats("s"), /memory-session: service is closed/);
});
