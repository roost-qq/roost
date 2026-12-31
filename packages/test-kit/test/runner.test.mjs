// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakeLlm,
  diffReplies,
  makeC2C,
  makeGroupAt,
  makeMessage,
  parseScenarioYaml,
  runScenario,
} from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const examplePath = join(here, "..", "..", "..", "scenarios", "adapter-qq-official", "echo-private.scenario.yaml");

function isTextSegment(segment) {
  if (segment.type === "text") return true;
  return segment.type === "markdown";
}

function segmentText(segment) {
  if (!isTextSegment(segment)) return "";
  if (typeof segment.text !== "string") return "";
  return segment.text;
}

const echoModules = {
  echo: ({ appId, now }) => ({
    name: "echo",
    apply(ctx) {
      ctx.on("message.received", (raw) => {
        const message = raw;
        const bot = ctx.get("adapter.qq-official@1");
        if (!bot) return;
        const text = message.segments.map(segmentText).join("");
        const reply = {
          id: globalThis.crypto.randomUUID(),
          platform: message.platform,
          botId: appId,
          channel: { ...message.channel },
          sender: { id: "bot", role: "owner" },
          segments: [{ type: "text", text }],
          timestamp: now(),
        };
        void Promise.resolve(bot.send(reply)).catch(() => {});
      });
    },
  }),
};

test("runScenario passes the example private echo scenario", async () => {
  const scenario = parseScenarioYaml(readFileSync(examplePath, "utf8"), "echo-private.scenario.yaml");
  const result = await runScenario(scenario, { modules: echoModules });
  assert.equal(result.id, "SC-ADAPTER-QQ-001");
  assert.equal(result.title, "私聊消息回显");
  assert.equal(result.ok, true);
  assert.deepEqual(result.diff, []);
  assert.equal(result.actual.length, 1);
  assert.equal(result.actual[0].channel.id, "g1");
  assert.equal(result.actual[0].channel.type, "private");
  assert.deepEqual(result.actual[0].segments, [{ type: "text", text: "hello" }]);
  assert.equal(result.actual[0].sender.id, "bot");
});

test("runScenario reports changed and missing replies in the diff", async () => {
  const result = await runScenario(
    {
      id: "SC-FAIL-001",
      given: { appId: "test-app", modules: ["echo"] },
      when: [{ event: "message", type: "c2c", id: "m1", content: "hello", sender: "u1", channel: "g1" }],
      expect: {
        replies: [
          { segments: [{ type: "text", text: "wrong" }], channel: "g1" },
          { segments: [{ type: "text", text: "second" }], channel: "g1" },
        ],
      },
    },
    { modules: echoModules },
  );
  assert.equal(result.ok, false);
  assert.ok(
    result.diff.some(
      (entry) =>
        entry.kind === "changed" &&
        entry.path === "replies[0].segments[0].text" &&
        entry.expected === "wrong" &&
        entry.actual === "hello",
    ),
  );
  assert.ok(result.diff.some((entry) => entry.kind === "missing" && entry.path === "replies[1]"));
  assert.equal(result.actual.length, 1);
});

test("runScenario supports silent expectations and groupAt echo", async () => {
  const silent = await runScenario(
    {
      id: "SC-SILENT-001",
      given: { modules: [] },
      when: [{ event: "message", type: "c2c", id: "m1", content: "hello", sender: "u1" }],
      expect: { silent: true },
    },
    { modules: echoModules },
  );
  assert.equal(silent.ok, true);
  assert.deepEqual(silent.diff, []);
  assert.equal(silent.actual.length, 0);

  const sandboxOnly = await runScenario({
    id: "SC-SILENT-003",
    given: { modules: ["adapter-sandbox"] },
    when: [{ event: "message", type: "c2c", id: "m1", content: "hello", sender: "u1" }],
    expect: { silent: true },
  });
  assert.equal(sandboxOnly.ok, true);
  assert.equal(sandboxOnly.actual.length, 0);

  const noisy = await runScenario(
    {
      id: "SC-SILENT-002",
      given: { modules: ["echo"] },
      when: [{ event: "message", type: "c2c", id: "m1", content: "hello", sender: "u1" }],
      expect: { silent: true },
    },
    { modules: echoModules },
  );
  assert.equal(noisy.ok, false);
  assert.equal(noisy.diff[0].kind, "extra");
  assert.equal(noisy.diff[0].path, "replies[0]");

  const group = await runScenario(
    {
      id: "SC-GROUP-001",
      given: { appId: "app-g", modules: ["echo"] },
      when: [{ event: "message", type: "groupAt", id: "m9", content: "ping", sender: "u9", groupId: "grp-9" }],
      expect: {
        replies: [
          {
            segments: [{ type: "text", text: "ping" }],
            channel: { id: "grp-9", type: "group" },
            sender: { id: "bot" },
          },
        ],
      },
    },
    { modules: echoModules },
  );
  assert.equal(group.ok, true);
  assert.equal(group.actual[0].channel.type, "group");
});

test("runScenario rejects unknown modules, events and message types", async () => {
  await assert.rejects(
    () => runScenario({ id: "SC-ERR-1", given: { modules: ["nope"] }, when: [], expect: { silent: true } }),
    /unknown module "nope"/,
  );
  await assert.rejects(
    () => runScenario({ id: "SC-ERR-4", given: { modules: ["echo"] }, when: [], expect: { silent: true } }),
    /scenario SC-ERR-4: unknown module "echo"/,
  );
  await assert.rejects(
    () =>
      runScenario({
        id: "SC-ERR-2",
        when: [{ event: "timer", type: "c2c", id: "m", sender: "u" }],
        expect: { silent: true },
      }),
    /unknown event "timer"/,
  );
  await assert.rejects(
    () =>
      runScenario({
        id: "SC-ERR-3",
        when: [{ event: "message", type: "dm", id: "m", sender: "u" }],
        expect: { silent: true },
      }),
    /unknown message type "dm"/,
  );
});

test("runScenario applies given.sendError once, always and rejects invalid values", async () => {
  const base = {
    id: "SC-SENDERR-001",
    given: { appId: "test-app", modules: ["echo"], sendError: "once" },
    when: [
      { event: "message", type: "c2c", id: "m1", content: "first", sender: "u1", channel: "g1" },
      { event: "message", type: "c2c", id: "m2", content: "second", sender: "u1", channel: "g1" },
    ],
    expect: {
      replies: [{ segments: [{ type: "text", text: "second" }], channel: "g1" }],
    },
  };

  const once = await runScenario(base, { modules: echoModules });
  assert.equal(once.ok, true);
  assert.equal(once.actual.length, 1);
  assert.equal(once.actual[0].segments[0].text, "second");

  const always = await runScenario(
    {
      ...base,
      id: "SC-SENDERR-002",
      given: { ...base.given, sendError: "always" },
      expect: { silent: true },
    },
    { modules: echoModules },
  );
  assert.equal(always.ok, true);
  assert.equal(always.actual.length, 0);

  await assert.rejects(
    () =>
      runScenario(
        { ...base, id: "SC-SENDERR-003", given: { ...base.given, sendError: "sometimes" } },
        { modules: echoModules },
      ),
    /given\.sendError must be "once" or "always"/,
  );
});

test("diffReplies reports extra replies and missing top-level replies", () => {
  const extra = diffReplies([], [makeMessage()]);
  assert.equal(extra.length, 1);
  assert.equal(extra[0].path, "replies[0]");
  assert.equal(extra[0].kind, "extra");

  const missing = diffReplies([{ channel: "g1" }], []);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].path, "replies[0]");
  assert.equal(missing[0].kind, "missing");
});

function replyModule(name, text, delayMs = 0) {
  return {
    name,
    apply(ctx) {
      const register = () => {
        ctx.on("message.received", (raw) => {
          const bot = ctx.get("adapter.qq-official@1");
          if (!bot) return;
          void bot.send({
            id: `${name}-reply`,
            platform: raw.platform,
            botId: "bot",
            channel: { ...raw.channel },
            sender: { id: "bot" },
            segments: [{ type: "text", text }],
            timestamp: 1,
          });
        });
      };
      if (delayMs === 0) {
        register();
        return;
      }
      return new Promise((resolve) => {
        setTimeout(() => {
          register();
          resolve();
        }, delayMs);
      });
    },
  };
}

test("runScenario waits for async module activation before dispatching when events", async () => {
  const modules = { delayed: () => replyModule("delayed", "late", 5) };
  const scenario = {
    id: "SC-ASYNC-001",
    given: { modules: ["delayed"] },
    when: [{ event: "message", type: "c2c", id: "m1", content: "hello", sender: "u1", channel: "g1" }],
  };
  const silent = await runScenario({ ...scenario, expect: { silent: true } }, { modules });
  assert.equal(silent.ok, false);
  assert.equal(silent.diff[0].kind, "extra");
  assert.equal(silent.actual.length, 1);
  const replied = await runScenario(
    {
      ...scenario,
      expect: { replies: [{ segments: [{ type: "text", text: "late" }], channel: "g1" }] },
    },
    { modules },
  );
  assert.equal(replied.ok, true);
  assert.equal(replied.actual[0].segments[0].text, "late");
});

test("runScenario awaits async module factories and keeps synchronous modules working", async () => {
  const modules = { asyncEcho: async () => replyModule("async-echo", "hello") };
  const result = await runScenario(
    {
      id: "SC-ASYNC-002",
      given: { modules: ["asyncEcho"] },
      when: [{ event: "message", type: "c2c", id: "m1", content: "hello", sender: "u1", channel: "g1" }],
      expect: { replies: [{ segments: [{ type: "text", text: "hello" }], channel: "g1" }] },
    },
    { modules },
  );
  assert.equal(result.ok, true);
  assert.equal(result.actual.length, 1);
});

function trackedModule(name, onDispose) {
  const service = `svc.${name}@1`;
  return {
    name,
    apply(ctx) {
      let hits = 0;
      ctx.effect(() => () => {
        ctx.emit("probe", name);
        onDispose({ servicePresent: ctx.has(service), listenerHits: hits });
      });
      ctx.provide(service, { name });
      ctx.on("probe", () => {
        hits += 1;
      });
    },
  };
}

test("runScenario disposes loaded modules when later modules fail, reject or time out", async () => {
  const cases = [
    {
      id: "SC-FAIL-002",
      names: ["first", "broken"],
      pattern: /scenario SC-FAIL-002: module factory failed: factory boom/,
      build: (onDispose) => ({
        first: () => trackedModule("first", onDispose),
        broken: () => {
          throw new Error("factory boom");
        },
      }),
    },
    {
      id: "SC-FAIL-003",
      names: ["first", "broken"],
      pattern: /scenario SC-FAIL-003: module factory failed: async factory boom/,
      build: (onDispose) => ({
        first: () => trackedModule("first", onDispose),
        broken: async () => {
          throw new Error("async factory boom");
        },
      }),
    },
    {
      id: "SC-FAIL-004",
      names: ["first", "bad"],
      pattern: /scenario SC-FAIL-004: module "bad" failed to activate: apply boom/,
      build: (onDispose) => ({
        first: () => trackedModule("first", onDispose),
        bad: () => ({
          name: "bad",
          apply() {
            return Promise.reject(new Error("apply boom"));
          },
        }),
      }),
    },
    {
      id: "SC-FAIL-005",
      names: ["first", "invalid"],
      pattern: /scenario SC-FAIL-005: module load failed/,
      build: (onDispose) => ({
        first: () => trackedModule("first", onDispose),
        invalid: () => null,
      }),
    },
    {
      id: "SC-TIMEOUT-001",
      names: ["stuck"],
      timeoutMs: 10,
      pattern: /scenario SC-TIMEOUT-001: module "stuck" activation timed out after 10ms/,
      build: (onDispose) => ({
        stuck: () => ({
          name: "stuck",
          apply(ctx) {
            ctx.effect(() => () => onDispose());
            return new Promise(() => {});
          },
        }),
      }),
    },
  ];
  for (const item of cases) {
    let disposed = false;
    let servicePresent = true;
    let listenerHits = -1;
    const onDispose = (info) => {
      disposed = true;
      if (!info) return;
      servicePresent = info.servicePresent;
      listenerHits = info.listenerHits;
    };
    await assert.rejects(
      () =>
        runScenario(
          { id: item.id, given: { modules: item.names }, when: [], expect: { silent: true } },
          { modules: item.build(onDispose), activationTimeoutMs: item.timeoutMs },
        ),
      item.pattern,
    );
    assert.equal(disposed, true, item.id);
    if (item.names[0] === "first") {
      assert.equal(servicePresent, false, `${item.id}: service cleaned`);
      assert.equal(listenerHits, 0, `${item.id}: listener cleaned`);
    }
  }
});

test("runScenario passes when async factories complete within the shared deadline", async () => {
  const modules = {
    slowButInTime: () =>
      new Promise((resolve) => {
        setTimeout(() => resolve(replyModule("slow-but-in-time", "in time", 0)), 2);
      }),
  };
  const result = await runScenario(
    {
      id: "SC-TIMEOUT-002",
      given: { modules: ["slowButInTime"] },
      when: [{ event: "message", type: "c2c", id: "m1", content: "hello", sender: "u1", channel: "g1" }],
      expect: { replies: [{ segments: [{ type: "text", text: "in time" }], channel: "g1" }] },
    },
    { modules, activationTimeoutMs: 500 },
  );
  assert.equal(result.ok, true);
  assert.equal(result.actual.length, 1);
});

test("runScenario releases earlier modules when an async factory never settles", async () => {
  let disposed = false;
  const modules = {
    first: () => trackedModule("first", () => { disposed = true; }),
    hanging: () => new Promise(() => {}),
  };
  const started = Date.now();
  await assert.rejects(
    () =>
      runScenario(
        {
          id: "SC-TIMEOUT-003",
          given: { modules: ["first", "hanging"] },
          when: [],
          expect: { silent: true },
        },
        { modules, activationTimeoutMs: 10 },
      ),
    /scenario SC-TIMEOUT-003: module factory timed out after 10ms/,
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `run must fail at the deadline, not hang (took ${elapsed}ms)`);
  assert.equal(disposed, true, "the first module was released when the factory deadline fired");
});

test("runScenario rejects instead of passing when a factory settles after the deadline", async () => {
  const disposed = [];
  const modules = {
    first: () => trackedModule("first", (info) => disposed.push(info)),
    lateFactory: () =>
      new Promise((resolve) => {
        setTimeout(() => resolve(replyModule("late-factory", "late", 0)), 55);
      }),
  };
  const started = Date.now();
  await assert.rejects(
    () =>
      runScenario(
        {
          id: "SC-TIMEOUT-004",
          given: { modules: ["first", "lateFactory"] },
          when: [{ event: "message", type: "c2c", id: "m1", content: "hello", sender: "u1", channel: "g1" }],
          expect: { silent: true },
        },
        { modules, activationTimeoutMs: 10 },
      ),
    /scenario SC-TIMEOUT-004: module factory timed out after 10ms/,
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 50, `timeout must fire at the 10ms deadline, not after the 55ms factory (took ${elapsed}ms)`);
  assert.equal(disposed.length, 1, "the adapter and the first module were released");
});

test("runScenario ignores a factory rejection that lands after the deadline", async () => {
  const modules = {
    first: () => trackedModule("first", () => {}),
    lateReject: () =>
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("late factory boom")), 55);
      }),
  };
  await assert.rejects(
    () =>
      runScenario(
        {
          id: "SC-TIMEOUT-005",
          given: { modules: ["first", "lateReject"] },
          when: [],
          expect: { silent: true },
        },
        { modules, activationTimeoutMs: 10 },
      ),
    /scenario SC-TIMEOUT-005: module factory timed out after 10ms/,
  );
  // The late rejection lands here; the deadline race already swallowed it, so
  // this wait must complete without surfacing an unhandled rejection.
  await new Promise((resolve) => setTimeout(resolve, 100));
});

test("fixture factories and fake LLM expose the minimal contracts", async () => {
  const message = makeMessage({ id: "x" });
  assert.equal(message.id, "x");
  assert.equal(message.platform, "qq-official");

  const c2c = makeC2C({ id: "m1", content: "hi", sender: "u1", channel: "ch" });
  assert.deepEqual(c2c.channel, { id: "ch", type: "private" });
  const group = makeGroupAt({ id: "m2", content: "yo", sender: "u2", groupId: "g2" });
  assert.deepEqual(group.channel, { id: "g2", type: "group" });
  assert.equal(group.sender.id, "u2");

  const llm = createFakeLlm(["first", "second"]);
  assert.deepEqual(await llm.complete({ prompt: "a" }), { content: "first", finishReason: "stop" });
  assert.deepEqual(await llm({ prompt: "b" }), { content: "second", finishReason: "stop" });
  assert.equal(llm.calls.length, 2);
  await assert.rejects(() => llm.complete(), /exhausted/);

  const dynamic = createFakeLlm((request) => `echo:${request.prompt}`);
  assert.deepEqual(await dynamic.complete({ prompt: "hi" }), { content: "echo:hi", finishReason: "stop" });
});
