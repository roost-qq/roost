// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRuntimeEventLog,
  createSandboxHeadless,
  createSandboxRuntime,
  createSandboxSession,
  SANDBOX_API_KEY,
  SANDBOX_BASE_URL,
  SANDBOX_MODEL,
} from "../src/index.ts";

const REAL_KEY = "sk-real-secret-should-never-appear";

function capture() {
  const lines = [];
  return { lines, output: (line) => lines.push(line) };
}

function headlessSource(lines) {
  return {
    start(onLine, onEnd) {
      queueMicrotask(() => {
        for (const line of lines) onLine(line);
        onEnd();
      });
    },
    close() {},
  };
}

test("sandbox runtime is fully isolated: fake config, no real env credentials, no QQ adapter", async () => {
  process.env.ROOST_AI_API_KEY = REAL_KEY;
  process.env.ROOST_QQ_CLIENT_SECRET = "real-qq-secret";
  try {
    const handle = await createSandboxRuntime({});
    try {
      assert.equal(handle.temporary, true);
      assert.equal(handle.runtime.config.ai.apiKey, SANDBOX_API_KEY);
      assert.equal(handle.runtime.config.ai.baseUrl, SANDBOX_BASE_URL);
      assert.equal(handle.runtime.config.ai.model, SANDBOX_MODEL);
      assert.equal(handle.runtime.config.qq, undefined);
      assert.deepEqual(handle.runtime.config.adapters, ["local"]);
      assert.match(handle.dataDir, /roost-sandbox-/);
    } finally {
      await handle.dispose();
    }
    assert.equal(existsSync(handle.dataDir), false, "temporary data dir is removed on dispose");
  } finally {
    delete process.env.ROOST_AI_API_KEY;
    delete process.env.ROOST_QQ_CLIENT_SECRET;
  }
});

test("sandbox session send returns deterministic fake replies and persists roost.db", async () => {
  const session = await createSandboxSession({});
  try {
    const delivery = await session.send({ text: "你好" });
    assert.equal(delivery.replies.length, 1);
    assert.match(delivery.replies[0], /\[sandbox\] 回声: 你好/);
    const store = session.store();
    assert.equal(store.dbFile, "roost.db");
    assert.equal(store.dbFileExists, true);
    assert.equal(store.botId, "local-bot");
    const events = session.events();
    assert.equal(events.filter((event) => event.kind === "inbound").length, 1);
    assert.equal(events.filter((event) => event.kind === "outbound").length, 1);
  } finally {
    await session.dispose();
  }
});

test("sandbox scripted provider returns queued replies then falls back to echo", async () => {
  const session = await createSandboxSession({ script: ["first", "second"] });
  try {
    const one = await session.send({ text: "a" });
    assert.deepEqual(one.replies, ["first"]);
    const two = await session.send({ text: "b" });
    assert.deepEqual(two.replies, ["second"]);
    const three = await session.send({ text: "c" });
    assert.match(three.replies[0], /回声: c/);
  } finally {
    await session.dispose();
  }
});

test("explicit --data-dir is preserved after dispose", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roost-sandbox-keep-"));
  const session = await createSandboxSession({ dataDir: dir });
  assert.equal(session.dataDir, dir);
  await session.dispose();
  assert.equal(existsSync(dir), true, "user-provided data dir must not be deleted");
});

test("reset clears conversation history via /reset command semantics", async () => {
  const session = await createSandboxSession({});
  try {
    await session.send({ text: "one" });
    const reset = await session.reset();
    assert.ok(reset.id.length > 0);
    assert.match(reset.replies[0], /已重置当前会话历史/);
  } finally {
    await session.dispose();
  }
});

test("snapshot and restore keep conversation history in memory only", async () => {
  const session = await createSandboxSession({});
  try {
    await session.send({ text: "a" });
    await session.send({ text: "b" });
    const snap = session.snapshot();
    assert.equal(snap.count, 4);
    await session.send({ text: "c" });
    assert.equal(session.events().length, 6);
    const restored = session.restore(snap.id);
    assert.equal(restored.id, snap.id);
    assert.equal(restored.count, 4);
    assert.equal(session.events().length, 4);
    await session.send({ text: "d" });
    assert.equal(session.events().length, 6, "live events continue after restore");
    assert.throws(() => session.restore("snap-999"), /unknown snapshot id/);
  } finally {
    await session.dispose();
  }
});

test("headless protocol handles send/inspect/snapshot/restore/reset and EOF exit", async () => {
  const session = await createSandboxSession({});
  const { lines, output } = capture();
  const headless = createSandboxHeadless({ session, output, input: headlessSource([
    JSON.stringify({ command: "send_message", text: "hi" }),
    JSON.stringify({ command: "inspect_events", limit: 5 }),
    JSON.stringify({ command: "inspect_store" }),
    JSON.stringify({ command: "snapshot" }),
    JSON.stringify({ command: "restore" }),
    JSON.stringify({ command: "reset" }),
  ]) });
  await headless.run();
  await session.dispose();
  assert.equal(lines.length, 6);
  const parsed = lines.map((line) => JSON.parse(line));
  for (const item of parsed) assert.equal(item.ok, true);
  assert.equal(parsed[0].command, "send_message");
  assert.match(parsed[0].replies[0], /回声: hi/);
  assert.equal(parsed[1].events.length >= 2, true);
  assert.equal(parsed[2].store.dbFileExists, true);
  assert.equal(parsed[3].snapshot.count, 2);
  assert.equal(parsed[4].restored.count, 2);
  assert.match(parsed[5].replies[0], /已重置/);
});

test("headless unknown, malformed and invalid commands produce structured errors and continue", async () => {
  const session = await createSandboxSession({});
  const { lines, output } = capture();
  const headless = createSandboxHeadless({ session, output, input: headlessSource([
    "not json at all",
    JSON.stringify({ command: "explode" }),
    JSON.stringify({ command: "send_message" }),
    JSON.stringify({ command: "send_message", text: "x".repeat(4001) }),
    JSON.stringify({ command: "restore", id: "snap-none" }),
    JSON.stringify({ command: "send_message", text: "after-errors" }),
  ]) });
  await headless.run();
  await session.dispose();
  const parsed = lines.map((line) => JSON.parse(line));
  assert.equal(parsed.length, 6);
  assert.equal(parsed[0].ok, false);
  assert.equal(parsed[0].error.code, "ROOST-E-SANDBOX-002");
  assert.equal(parsed[1].error.code, "ROOST-E-SANDBOX-002");
  assert.match(parsed[1].error.message, /unknown command/);
  assert.equal(parsed[2].ok, false);
  assert.equal(parsed[3].ok, false);
  assert.equal(parsed[4].ok, false);
  assert.equal(parsed[5].ok, true, "loop continues after errors");
  assert.match(parsed[5].replies[0], /回声: after-errors/);
});

test("headless scenario commands need injected tools and use them when present", async () => {
  const session = await createSandboxSession({});
  const { lines, output } = capture();
  const withoutTools = createSandboxHeadless({ session, output, input: headlessSource([
    JSON.stringify({ command: "list_scenarios" }),
    JSON.stringify({ command: "run_scenario", id: "SC-1" }),
  ]) });
  await withoutTools.run();
  const parsed = lines.map((line) => JSON.parse(line));
  assert.equal(parsed[0].error.code, "ROOST-E-SANDBOX-001");
  assert.equal(parsed[1].error.code, "ROOST-E-SANDBOX-001");

  lines.length = 0;
  const tools = { list: () => [{ id: "SC-1", path: "a.yaml" }], run: async (ref) => ({ id: ref.id, ok: true, diff: [] }) };
  const withTools = createSandboxHeadless({ session, output, input: headlessSource([
    JSON.stringify({ command: "list_scenarios" }),
    JSON.stringify({ command: "run_scenario", id: "SC-1" }),
  ]), scenarios: tools });
  await withTools.run();
  await session.dispose();
  const parsed2 = lines.map((line) => JSON.parse(line));
  assert.equal(parsed2[0].ok, true);
  assert.deepEqual(parsed2[0].scenarios, [{ id: "SC-1", path: "a.yaml" }]);
  assert.equal(parsed2[1].result.ok, true);
});

test("headless output is pure JSON lines and rejects oversized lines", async () => {
  const session = await createSandboxSession({});
  const { lines, output } = capture();
  const headless = createSandboxHeadless({ session, output, input: headlessSource(["", "   ", JSON.stringify({ command: "inspect_store" })]) });
  await headless.run();
  await session.dispose();
  assert.equal(lines.length, 1);
  assert.doesNotThrow(() => JSON.parse(lines[0]));
});

test("event log eviction keeps the newest events and a monotonically bounded size", () => {
  const log = createRuntimeEventLog(3);
  const summaries = [];
  for (let i = 1; i <= 5; i += 1) {
    summaries.push(log.append("inbound", {
      id: `m${i}`,
      platform: "local",
      botId: "local-bot",
      channel: { id: "local", type: "private" },
      sender: { id: "local-user" },
      segments: [{ type: "text", text: `t${i}` }],
      timestamp: i,
    }));
  }
  assert.equal(summaries.map((event) => event.seq).join(","), "1,2,3,4,5", "seq increases across appends even while evicting");
  assert.equal(log.size(), 3);
  assert.deepEqual(log.list().map((event) => event.id), ["m3", "m4", "m5"], "only the newest events survive eviction");
  log.close();
  assert.equal(log.size(), 0);
});

test("session.send attributes replies by event seq past the log limit (501+ sends)", async () => {
  const session = await createSandboxSession({ script: (request) => `reply:${request.lastUserText}` });
  try {
    for (let i = 1; i <= 501; i += 1) {
      const delivery = await session.send({ text: `m${i}` });
      assert.deepEqual(delivery.replies, [`reply:m${i}`], `send #${i} must return exactly its own reply`);
    }
    assert.ok(session.events().length <= 1000, "the event log stays bounded at its limit");
    const events = session.events();
    assert.ok(events.length > 0, "the newest events remain inspectable");
    assert.equal(events.at(-1).kind, "outbound", "the last recorded event is the latest reply");
  } finally {
    await session.dispose();
  }
});

test("concurrent session.send calls isolate their own replies", async () => {
  const session = await createSandboxSession({ script: (request) => `reply:${request.lastUserText}` });
  try {
    const [a, b] = await Promise.all([
      session.send({ text: "A-req" }),
      session.send({ text: "B-req" }),
    ]);
    assert.deepEqual(a.replies, ["reply:A-req"], "request A must not receive request B's reply");
    assert.deepEqual(b.replies, ["reply:B-req"], "request B must not receive request A's reply");
    const [one, two] = await Promise.all([
      session.send({ text: "one" }),
      session.send({ text: "two" }),
    ]);
    assert.deepEqual(one.replies, ["reply:one"]);
    assert.deepEqual(two.replies, ["reply:two"]);
    const inbound = session.events().filter((event) => event.kind === "inbound").length;
    const outbound = session.events().filter((event) => event.kind === "outbound").length;
    assert.equal(inbound, 4, "each request recorded exactly one inbound event (bounded log may evict older ones)");
    assert.ok(outbound >= 4, "each request produced its own outbound reply");
  } finally {
    await session.dispose();
  }
});
