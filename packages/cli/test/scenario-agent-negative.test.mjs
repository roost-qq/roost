// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { agentCommandModule } from "@roost/agent-command";
import {
  createSandboxAdapter,
  createTestHost,
  runScenario,
} from "@roost/test-kit";
import { createAgentCommandScenarioModule, SCENARIO_MODULES } from "../src/scenario.ts";

async function bootAgentHost(options = {}) {
  const appId = options.appId ?? "app-neg";
  const host = createTestHost();
  const now = () => host.clock.now();
  const adapter = createSandboxAdapter({ appId, platform: "qq-official", now });
  host.load(adapter.module);
  const wrapper = createAgentCommandScenarioModule({ appId, now, config: options.config });
  host.load(wrapper);
  await Promise.all(host.ctx.fibers.map((f) => f.ready));
  const agent = host.ctx.get("agent@1");
  let seq = 0;
  return {
    host,
    adapter,
    agent,
    ai: host.ctx.get("ai.chat@1"),
    session: host.ctx.get("session@1"),
    async send(sender, content, extra = {}) {
      seq += 1;
      host.emitMessage({
        id: extra.id ?? `nm-${seq}`,
        platform: "qq-official",
        botId: appId,
        channel: extra.channel ?? { id: extra.channelId ?? `dm-${sender}`, type: "private" },
        sender: { id: sender },
        segments: [{ type: "text", text: content }],
        timestamp: now(),
      });
      await agent.whenIdle();
    },
    dispose: () => host.dispose(),
  };
}

const lastUserContents = (request) =>
  request.messages.filter((m) => m.role !== "system").map((m) => `${m.role}:${m.content}`);

test("default script exhaustion surfaces errorReply without crashing and later script entries still run", async () => {
  const result = await runScenario(
    {
      id: "SC-EXHAUST-DEFAULT",
      given: {
        modules: [
          { module: "agent-command", config: { llm: { script: [{ content: "first-only" }] } } },
        ],
      },
      when: [
        { event: "message", type: "c2c", id: "m1", sender: "u1", content: "q1", channel: "c1" },
        { event: "message", type: "c2c", id: "m2", sender: "u1", content: "q2", channel: "c1" },
      ],
      expect: {
        replies: [
          { segments: [{ type: "text", text: "first-only" }] },
          { segments: [{ type: "text", text: "抱歉，模型调用失败，请稍后再试。" }] },
        ],
      },
    },
    { modules: SCENARIO_MODULES },
  );
  assert.equal(result.ok, true, JSON.stringify(result.diff));
});

test("llm.exhausted='empty' returns empty model content which agent drops as empty-model (no fake reply)", async () => {
  const h = await bootAgentHost({
    config: {
      llm: { exhausted: "empty", script: [{ content: "real-one" }] },
    },
  });
  try {
    await h.send("u1", "q1");
    await h.send("u1", "q2");
    await h.send("u1", "q3");
    assert.deepEqual(h.host.sent.map((m) => m.segments[0].text), ["real-one"]);
    const snap = h.agent.metrics.snapshot();
    assert.equal(snap.modelErrors, 0);
    assert.equal(snap.ignoredByReason["empty-model"], 2);
  } finally {
    await h.dispose();
  }
});

test("failed model turns never pollute session history and scopes isolate dm peers and groups", async () => {
  const h = await bootAgentHost({
    config: {
      llm: {
        script: [
          { error: "turn1-fatal-error" },
          { content: "turn2-answer" },
          { content: "u2-answer" },
          { content: "g1-answer" },
          { content: "g2-answer" },
        ],
      },
    },
  });
  try {
    await h.send("u1", "u1-first-failed-q", { channelId: "dm-shared-id" });
    assert.equal(h.agent.metrics.snapshot().modelErrors, 1);
    await h.send("u1", "u1-second-q", { channelId: "dm-shared-id" });
    assert.equal(h.ai.calls.length, 2);
    assert.deepEqual(lastUserContents(h.ai.calls[1].request), ["user:u1-second-q"]);

    // Same channel id, different sender peer -> separate dm scope under default per-channel-peer.
    await h.send("u2", "u2-first-q", { channelId: "dm-shared-id" });
    assert.deepEqual(lastUserContents(h.ai.calls[2].request), ["user:u2-first-q"]);

    await h.send("u1", "group-1-first", { channel: { id: "gA", type: "group" } });
    assert.deepEqual(lastUserContents(h.ai.calls[3].request), ["user:group-1-first"]);
    await h.send("u2", "group-2-first", { channel: { id: "gB", type: "group" } });
    assert.deepEqual(lastUserContents(h.ai.calls[4].request), ["user:group-2-first"]);

    const scopes = await h.session.scopes();
    assert.equal(scopes.length, 4);
    const stats = await Promise.all(scopes.map((s) => h.session.stats(s)));
    assert.deepEqual(stats.map((s) => s.count).sort((a, b) => a - b), [2, 2, 2, 2]);
  } finally {
    await h.dispose();
  }
});

test("/reset clears session memory and subsequent model calls start from empty history", async () => {
  const h = await bootAgentHost({
    config: { llm: { script: [{ content: "ans-1" }, { content: "ans-2" }] } },
  });
  try {
    await h.send("u1", "记住 alpha");
    await h.send("u1", "/reset");
    assert.equal(textOfLast(h.host.sent), "已重置当前会话历史。");
    await h.send("u1", "忘掉后的提问");
    assert.deepEqual(lastUserContents(h.ai.calls[1].request), ["user:忘掉后的提问"]);
    assert.equal(h.ai.calls.length, 2, "/reset must not call the model");
  } finally {
    await h.dispose();
  }
});

function textOfLast(messages) {
  return messages.at(-1).segments.filter((s) => s.type === "text").map((s) => s.text).join("");
}

test("scenario module wrapper disposes child plugin, unprovides services, closes session and removes listeners", async () => {
  const h = await bootAgentHost({ config: { llm: { script: [{ content: "once" }] } } });
  await h.send("u1", "before dispose");
  assert.equal(h.host.sent.length, 1);
  assert.equal(h.host.ctx.has("ai.chat@1"), true);
  assert.equal(h.host.ctx.has("session@1"), true);
  assert.ok(h.host.ctx.get("agent@1"));
  assert.ok(h.host.ctx.get("agent-command.metrics@1"));

  const sessionRef = h.session;
  const aiRef = h.ai;
  await h.dispose();

  assert.equal(h.host.ctx.has("ai.chat@1"), false);
  assert.equal(h.host.ctx.has("session@1"), false);
  assert.equal(h.host.ctx.get("agent@1"), undefined);
  assert.equal(h.host.ctx.get("agent-command.metrics@1"), undefined);
  assert.equal(h.host.ctx.fibers.length, 0);
  assert.equal(h.adapter.bot.closed, true);
  await assert.rejects(() => sessionRef.stats("anything"), /memory-session: service is closed/);

  h.host.emitMessage({
    id: "after-dispose",
    platform: "qq-official",
    botId: "app-neg",
    channel: { id: "dm-u1", type: "private" },
    sender: { id: "u1" },
    segments: [{ type: "text", text: "should be ignored" }],
    timestamp: 1,
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(aiRef.calls.length, 1, "listener must be removed after dispose");
});

test("factory throws synchronously on invalid config before any module or service is created", () => {
  const badConfigs = [
    "scalar-config",
    null,
    [1, 2],
    { unknownRoot: 1 },
    { llm: { apiKey: "sk-should-not-leak-in-error" } },
    { llm: { script: [{ content: 42 }] } },
    { llm: { script: [{ error: 99 }] } },
    { llm: { exhausted: "forever" } },
    { llm: { chunkSize: 0 } },
    { session: { maxMessages: -2 } },
    { agent: { logger: () => {} } },
    { agent: { secrets: ["s"] } },
    { agent: { now: 123 } },
    { agent: { sleep: () => {} } },
    { agent: { uuid: "fixed" } },
    { agent: { message: "unsupported-field" } },
    { agent: { maxMessages: -1 } },
    { agent: { trigger: { groupPassthrough: "maybe" } } },
    { agent: { access: { owners: "u1" } } },
    { agent: { output: { format: "html" } } },
    { agent: { trigger: { extraKey: true } } },
    { agent: { access: { whitelist: { extraList: [] } } } },
  ];
  for (const config of badConfigs) {
    assert.throws(
      () => createAgentCommandScenarioModule({ appId: "a", now: () => 0, config }),
      /agent-command scenario:|agent-command: |scripted-ai:/,
      JSON.stringify(config),
    );
  }
  try {
    createAgentCommandScenarioModule({ appId: "a", now: () => 0, config: { llm: { apiKey: "sk-should-not-leak-in-error" } } });
    assert.fail("expected apiKey rejection");
  } catch (error) {
    assert.ok(!error.message.includes("sk-should-not-leak-in-error"), "error must not echo credential-like values");
  }
});

test("script entry with own __proto__ or unsupported key is rejected by scripted fixture", () => {
  const evil = {};
  Object.defineProperty(evil, "__proto__", { value: { x: 1 }, enumerable: true });
  assert.throws(
    () => createAgentCommandScenarioModule({ appId: "a", now: () => 0, config: { llm: { script: [evil] } } }),
    /unsupported field "__proto__"/,
  );
  assert.equal({}.x, undefined);
});

test("runner rejects invalid agent config through module factory failure and duplicate modules roll back cleanly", async () => {
  const baseWhen = [{ event: "message", type: "c2c", id: "m1", sender: "u1", content: "hi" }];
  await assert.rejects(
    () =>
      runScenario(
        {
          id: "SC-BAD-AGENT-CFG",
          given: { modules: [{ module: "agent-command", config: { agent: { maxMessages: -5 } } }] },
          when: baseWhen,
          expect: { silent: true },
        },
        { modules: SCENARIO_MODULES },
      ),
    /scenario SC-BAD-AGENT-CFG: module factory failed: agent-command: maxMessages must be an integer >= 0/,
  );

  await assert.rejects(
    () =>
      runScenario(
        {
          id: "SC-DUP-AGENT",
          given: { modules: [{ module: "agent-command", config: {} }, { module: "agent-command", config: {} }] },
          when: baseWhen,
          expect: { silent: true },
        },
        { modules: SCENARIO_MODULES },
      ),
    /already provided/,
  );

  // A subsequent clean run proves no cross-scenario listener or service leakage from the failed run.
  const clean = await runScenario(
    {
      id: "SC-AFTER-CLEANUP",
      given: { modules: [{ module: "agent-command", config: { llm: { script: [{ content: "clean" }] } } }] },
      when: baseWhen,
      expect: { replies: [{ segments: [{ type: "text", text: "clean" }] }] },
    },
    { modules: SCENARIO_MODULES },
  );
  assert.equal(clean.ok, true);
});

test("scenario timeout on a stuck sibling module disposes agent-command promptly without hanging", async () => {
  const started = Date.now();
  await assert.rejects(
    () =>
      runScenario(
        {
          id: "SC-AGENT-TIMEOUT",
          given: { modules: [{ module: "agent-command", config: { llm: { script: [{ content: "x" }] } } }, "stuck"] },
          when: baseWhenMsg(),
          expect: { silent: true },
        },
        {
          modules: {
            ...SCENARIO_MODULES,
            stuck: () => ({ name: "stuck", apply: () => new Promise(() => {}) }),
          },
          activationTimeoutMs: 30,
        },
      ),
    /scenario SC-AGENT-TIMEOUT: module "stuck" activation timed out after 30ms/,
  );
  assert.ok(Date.now() - started < 2_000, "scenario cleanup must be bounded");
});

function baseWhenMsg() {
  return [{ event: "message", type: "c2c", id: "m1", sender: "u1", content: "hi" }];
}

test("scenario expectations catch regressions: wrong text diff and silent expectation catches extra replies", async () => {
  const scenario = {
    id: "SC-SENSITIVITY",
    given: { modules: [{ module: "agent-command", config: { llm: { script: [{ content: "real-reply" }] } } }] },
    when: baseWhenMsg(),
  };
  const wrongText = await runScenario({ ...scenario, expect: { replies: [{ segments: [{ type: "text", text: "expected-other" }] }] } }, { modules: SCENARIO_MODULES });
  assert.equal(wrongText.ok, false);
  assert.ok(wrongText.diff.some((d) => d.kind === "changed" && d.path === "replies[0].segments[0].text"));

  const wrongSilent = await runScenario({ ...scenario, expect: { silent: true } }, { modules: SCENARIO_MODULES });
  assert.equal(wrongSilent.ok, false);
  assert.equal(wrongSilent.diff[0].kind, "extra");

  await assert.rejects(
    () => runScenario({ ...scenario, expect: {} }, { modules: SCENARIO_MODULES }),
    /expect must contain at least one assertion/,
  );
});

test("redaction surface: scenario factory emits no logs, reads no env secrets, and does not leak model errors or prompts", async () => {
  const fakeEnvSecret = "sk-sentinel-env-secret-77665544";
  const prevKey = process.env.ROOST_AI_API_KEY;
  const prevSecret = process.env.ROOST_QQ_CLIENT_SECRET;
  process.env.ROOST_AI_API_KEY = fakeEnvSecret;
  process.env.ROOST_QQ_CLIENT_SECRET = "qq-secret-sentinel-334455";
  const chunks = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (c) => {
    chunks.push(String(c));
    return true;
  };
  process.stderr.write = (c) => {
    chunks.push(String(c));
    return true;
  };
  try {
    const result = await runScenario(
      {
        id: "SC-REDACT-SURFACE",
        given: {
          modules: [
            {
              module: "agent-command",
              config: { llm: { script: [{ error: `provider failed token=${fakeEnvSecret} Bearer abcdef123456` }] } },
            },
          ],
        },
        when: [{ event: "message", type: "c2c", id: "m1", sender: "u1", content: `user prompt ${fakeEnvSecret}`, channel: "c1" }],
        expect: { replies: [{ segments: [{ type: "text", text: "抱歉，模型调用失败，请稍后再试。" }] }] },
      },
      { modules: SCENARIO_MODULES },
    );
    assert.equal(result.ok, true);
    const out = chunks.join("");
    assert.equal(out, "", "scenario run with default factory logger must write nothing to stdout/stderr");
    assert.ok(!JSON.stringify(result.actual).includes(fakeEnvSecret));
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    if (prevKey === undefined) delete process.env.ROOST_AI_API_KEY;
    else process.env.ROOST_AI_API_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.ROOST_QQ_CLIENT_SECRET;
    else process.env.ROOST_QQ_CLIENT_SECRET = prevSecret;
  }
});

test("real agentCommandModule reference remains untouched and factory reuses real implementation", () => {
  assert.equal(agentCommandModule.name, "agent-command");
  const mod = createAgentCommandScenarioModule({ appId: "a", now: () => 0, config: {} });
  assert.equal(mod.name, "agent-command");
  assert.equal(typeof mod.apply, "function");
});
