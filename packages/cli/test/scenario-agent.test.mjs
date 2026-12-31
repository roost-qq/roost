// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHelpText, resolveConfig } from "@roost/agent-command";
import {
  createSandboxAdapter,
  createTestHost,
  parseScenarioYaml,
  runScenario,
} from "@roost/test-kit";
import { createAgentCommandScenarioModule, runScenarioCli, SCENARIO_MODULES } from "../src/scenario.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const agentScenarioDir = join(root, "scenarios", "agent-command");

function textOf(message) {
  return message.segments.filter((s) => s.type === "text").map((s) => s.text).join("");
}

async function createHarness(options = {}) {
  const appId = options.appId ?? "app-1";
  const platform = options.platform ?? "qq-official";
  const host = createTestHost();
  const now = () => host.clock.now();
  const adapter = createSandboxAdapter({ appId, platform, now });
  host.load(adapter.module);
  if (options.extraPlatform) {
    const extraAdapter = createSandboxAdapter({ appId, platform: options.extraPlatform, now });
    host.load(extraAdapter.module);
  }
  host.load(createAgentCommandScenarioModule({ appId, now, config: options.config }));
  await Promise.all(host.ctx.fibers.map((f) => f.ready));
  const agent = host.ctx.get("agent@1");
  let msgSeq = 0;
  return {
    host,
    adapter,
    agent,
    ai: host.ctx.get("ai.chat@1"),
    session: host.ctx.get("session@1"),
    async send(input = {}) {
      msgSeq += 1;
      const msg = {
        id: input.id ?? `hm-${msgSeq}`,
        platform: input.platform ?? platform,
        botId: input.botId ?? appId,
        channel: input.channel ?? { id: input.channelId ?? (input.groupId ? input.groupId : "dm-1"), type: input.groupId ? "group" : "private" },
        sender: { id: input.sender ?? "u1" },
        segments: input.segments ?? [{ type: "text", text: input.text ?? "hello" }],
        timestamp: now(),
      };
      host.emitMessage(msg);
      await agent.whenIdle();
      return msg;
    },
    async dispose() {
      await host.dispose();
    },
  };
}

async function captureWrites(fn) {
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
    const value = await fn();
    return { value, output: chunks.join("") };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

test("all five agent-command scenario YAML files parse and pass with strict expectations", async () => {
  const files = readdirSync(agentScenarioDir).filter((f) => f.endsWith(".scenario.yaml")).sort();
  assert.equal(files.length, 5);
  const ids = new Set();
  for (const file of files) {
    const doc = parseScenarioYaml(readFileSync(join(agentScenarioDir, file), "utf8"), file);
    ids.add(doc.id);
    assert.equal(doc.module, "agent-command");
    assert.equal(doc.given.platform, "qq-official");
    assert.equal(doc.given.appId, "test-app");
    const result = await runScenario(doc, { modules: SCENARIO_MODULES });
    assert.equal(result.ok, true, `${doc.id} diff: ${JSON.stringify(result.diff)}`);
    assert.deepEqual(result.diff, []);
  }
  assert.deepEqual([...ids].sort(), ["SC-AGENT-001", "SC-AGENT-002", "SC-AGENT-003", "SC-AGENT-004", "SC-AGENT-005"]);
});

test("runScenarioCli filter SC-AGENT runs the five new scenarios and reports JSON 5/5", async () => {
  const { value: code, output } = await captureWrites(() =>
    runScenarioCli({ dir: join(root, "scenarios"), cwd: root, filter: "SC-AGENT", json: true }),
  );
  assert.equal(code, 0);
  const parsed = JSON.parse(output);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.total, 5);
  assert.equal(parsed.passed, 5);
});

test("module alias `agent` and string-only `agent-command` module entries work with explicit defaults", async () => {
  const aliased = await runScenario(
    {
      id: "SC-ALIAS-AGENT",
      given: { modules: [{ name: "agent", config: { llm: { script: [{ content: "alias-ok" }] } } }] },
      when: [{ event: "message", type: "c2c", id: "m1", sender: "u1", content: "hi", channel: "c1" }],
      expect: { replies: [{ segments: [{ type: "text", text: "alias-ok" }], channel: "c1" }] },
    },
    { modules: SCENARIO_MODULES },
  );
  assert.equal(aliased.ok, true);

  // String entry -> config undefined -> llm.script defaults to [] -> model call hits documented exhaustion -> errorReply.
  const exhaustedDefault = await runScenario(
    {
      id: "SC-STRING-MODULE",
      given: { modules: ["agent-command"] },
      when: [{ event: "message", type: "c2c", id: "m1", sender: "u1", content: "hi", channel: "c1" }],
      expect: { replies: [{ segments: [{ type: "text", text: "抱歉，模型调用失败，请稍后再试。" }], channel: "c1" }] },
    },
    { modules: SCENARIO_MODULES },
  );
  assert.equal(exhaustedDefault.ok, true);
});

test("agent.stream=true consumes chatStream deltas and chunkSize config", async () => {
  const result = await runScenario(
    {
      id: "SC-STREAM",
      given: {
        appId: "bot-stream",
        modules: [
          {
            module: "agent-command",
            config: {
              llm: {
                chunkSize: 2,
                script: [
                  { streamChunks: ["流式", "拼接"], finishReason: "stop", model: "m1" },
                  { content: "按长切片" },
                ],
              },
              agent: { stream: true },
            },
          },
        ],
      },
      when: [
        { event: "message", type: "c2c", id: "m1", sender: "u1", content: "s1", channel: "c1" },
        { event: "message", type: "c2c", id: "m2", sender: "u1", content: "s2", channel: "c1" },
      ],
      expect: {
        replies: [
          { segments: [{ type: "text", text: "流式拼接" }], channel: { id: "c1", type: "private" } },
          { segments: [{ type: "text", text: "按长切片" }], channel: { id: "c1", type: "private" } },
        ],
      },
    },
    { modules: SCENARIO_MODULES },
  );
  assert.equal(result.ok, true, JSON.stringify(result.diff));
  assert.equal(result.actual[0].botId, "bot-stream");
});

test("default permissions grant no owner: public /help and private self /reset work, privileged commands deny", async () => {
  const help = buildHelpText(resolveConfig({}));
  const scenarios = [
    { when: [{ event: "message", type: "c2c", id: "c1", sender: "u1", content: "/help", channel: "dm" }], text: help, ch: { id: "dm", type: "private" }, replyId: undefined },
    { when: [{ event: "message", type: "c2c", id: "s1", sender: "u1", content: "/status", channel: "dm" }], text: "无权限：仅所有者或管理员可查看状态。", ch: { id: "dm", type: "private" }, replyId: undefined },
    { when: [{ event: "message", type: "groupAt", id: "o1", sender: "u1", content: "/off", groupId: "g1" }], text: "无权限：仅所有者或管理员可切换群开关。", ch: { id: "g1", type: "group" }, replyId: "o1" },
    { when: [{ event: "message", type: "groupAt", id: "r1", sender: "u1", content: "/reset", groupId: "g1" }], text: "无权限：仅所有者或管理员可重置当前会话。", ch: { id: "g1", type: "group" }, replyId: "r1" },
    { when: [{ event: "message", type: "c2c", id: "r2", sender: "u1", content: "/reset", channel: "dm" }], text: "已重置当前会话历史。", ch: { id: "dm", type: "private" }, replyId: undefined },
  ];
  for (const item of scenarios) {
    const segments = item.replyId ? [{ type: "reply", messageId: item.replyId }, { type: "text", text: item.text }] : [{ type: "text", text: item.text }];
    const result = await runScenario(
      {
        id: `SC-PERM-DEFAULT-${item.when[0].id}`,
        given: { modules: [{ module: "agent-command", config: {} }] },
        when: item.when,
        expect: { replies: [{ segments, channel: item.ch }] },
      },
      { modules: SCENARIO_MODULES },
    );
    assert.equal(result.ok, true, `${item.when[0].content}: ${JSON.stringify(result.diff)}`);
  }
});

test("explicit owners/admins with platform:id prevent cross-platform and sender-id impersonation", async () => {
  const h = await createHarness({
    extraPlatform: "other-platform",
    config: { agent: { access: { owners: ["qq-official:alice"], admins: ["qq-official:admin1"] } } },
  });
  try {
    await h.send({ platform: "other-platform", groupId: "g1", sender: "alice", text: "/off", id: "x1" });
    assert.equal(h.host.sent.length, 1);
    assert.equal(h.host.sent[0].platform, "other-platform");
    assert.equal(textOf(h.host.sent[0]), "无权限：仅所有者或管理员可切换群开关。");

    await h.send({ groupId: "g1", sender: "alice2", text: "/off", id: "x2" });
    assert.equal(textOf(h.host.sent[1]), "无权限：仅所有者或管理员可切换群开关。");
    assert.equal(h.host.sent[1].platform, "qq-official");

    await h.send({ groupId: "g1", sender: "admin1", text: "/status", id: "x3" });
    assert.match(textOf(h.host.sent[2]), /^作用域: /);

    await h.send({ groupId: "g1", sender: "alice", text: "/off", id: "x4" });
    assert.equal(textOf(h.host.sent[3]), "本群对话已关闭。");
    assert.equal(h.adapter.sent.filter((m) => m.platform === "qq-official").length, 3);
  } finally {
    await h.dispose();
  }
});

test("plain-id owners follow 020 identity semantics and cannot be forged with a different sender id", async () => {
  const h = await createHarness({
    extraPlatform: "other-platform",
    config: { agent: { access: { owners: ["bob"] } } },
  });
  try {
    await h.send({ platform: "other-platform", groupId: "g1", sender: "bob", text: "/off", id: "p1" });
    assert.equal(textOf(h.host.sent[0]), "本群对话已关闭。");
    await h.send({ platform: "other-platform", groupId: "g1", sender: "bobby", text: "/on", id: "p2" });
    assert.equal(textOf(h.host.sent[1]), "无权限：仅所有者或管理员可切换群开关。");
  } finally {
    await h.dispose();
  }
});

test("blacklist overrides owners and commands and supports platform:id or plain id entries", async () => {
  const result = await runScenario(
    {
      id: "SC-BLACKLIST",
      given: {
        modules: [
          {
            module: "agent-command",
            config: {
              agent: {
                access: {
                  owners: ["qq-official:banned-owner"],
                  blacklist: { users: ["qq-official:banned-user", "banned-owner"] },
                },
              },
            },
          },
        ],
      },
      when: [
        { event: "message", type: "c2c", id: "b1", sender: "banned-user", content: "hello", channel: "dm1" },
        { event: "message", type: "groupAt", id: "b2", sender: "banned-owner", content: "/off", groupId: "g1" },
        { event: "message", type: "c2c", id: "b3", sender: "banned-owner", content: "/reset", channel: "dm2" },
      ],
      expect: { silent: true },
    },
    { modules: SCENARIO_MODULES },
  );
  assert.equal(result.ok, true);
  assert.equal(result.actual.length, 0);
});

test("trigger routing boundaries: groupPassthrough off/always/mention, explicit mention and privateDirect", async () => {
  const mentionOff = await createHarness({
    config: { llm: { script: [{ content: "m-ok" }, { content: "p-ok" }] }, agent: { trigger: { mentionPlatforms: [] } } },
  });
  try {
    await mentionOff.send({ groupId: "g1", text: "群聊纯文本未提及" });
    assert.equal(mentionOff.host.sent.length, 0);
    await mentionOff.send({
      groupId: "g1",
      id: "g-mention",
      segments: [{ type: "mention", userId: "app-1" }, { type: "text", text: "群聊显式提及" }],
    });
    assert.equal(mentionOff.host.sent.length, 1);
    assert.equal(textOf(mentionOff.host.sent[0]), "m-ok");
    await mentionOff.send({ text: "私聊直通" });
    assert.equal(textOf(mentionOff.host.sent[1]), "p-ok");
  } finally {
    await mentionOff.dispose();
  }

  const groupOff = await createHarness({
    config: {
      llm: { script: [{ content: "dm-ok" }] },
      agent: { trigger: { groupPassthrough: "off" } },
    },
  });
  try {
    await groupOff.send({ groupId: "g2", text: "!group-off-prefix" });
    assert.equal(groupOff.host.sent.length, 0);
    await groupOff.send({ groupId: "g2", text: "/help" });
    assert.match(textOf(groupOff.host.sent[0]), /^可用指令：/);
    await groupOff.send({ text: "私聊不受 groupPassthrough=off 影响" });
    assert.equal(textOf(groupOff.host.sent[1]), "dm-ok");
    assert.equal(groupOff.ai.calls.length, 1);
  } finally {
    await groupOff.dispose();
  }

  const passthrough = await createHarness({
    config: {
      llm: { script: [{ content: "prefixed" }, { content: "pass-always" }] },
      agent: { trigger: { groupPassthrough: "always", mentionPlatforms: [], privateDirect: false } },
    },
  });
  try {
    await passthrough.send({ text: "私聊非前缀被关闭" });
    assert.equal(passthrough.host.sent.length, 0);
    await passthrough.send({ text: "!private-prefix" });
    assert.equal(textOf(passthrough.host.sent[0]), "prefixed");
    await passthrough.send({ groupId: "g3", text: "群透传 always 普通文本" });
    assert.equal(textOf(passthrough.host.sent[1]), "pass-always");
  } finally {
    await passthrough.dispose();
  }
});

test("group switch without KV degrades to memory: owner /off ignores group chat, /on restores", async () => {
  const h = await createHarness({
    config: {
      llm: { script: [{ content: "dm-while-group-off" }, { content: "group-after-on" }] },
      agent: { access: { owners: ["qq-official:owner"] } },
    },
  });
  try {
    await h.send({ groupId: "gs1", sender: "owner", text: "/off", id: "gs-off" });
    assert.equal(textOf(h.host.sent[0]), "本群对话已关闭。");
    await h.send({ groupId: "gs1", sender: "user", text: "群开关关闭期间普通发言" });
    assert.equal(h.host.sent.length, 1);
    await h.send({ groupId: "gs1", sender: "user", text: "!前缀在关闭群同样忽略" });
    assert.equal(h.host.sent.length, 1);
    await h.send({ sender: "user", text: "私聊不受群开关影响" });
    assert.equal(textOf(h.host.sent[1]), "dm-while-group-off");
    await h.send({ groupId: "gs1", sender: "owner", text: "/on", id: "gs-on" });
    assert.equal(textOf(h.host.sent[2]), "本群对话已开启。");
    await h.send({ groupId: "gs1", sender: "user", text: "恢复后群聊提问" });
    assert.equal(textOf(h.host.sent[3]), "group-after-on");
  } finally {
    await h.dispose();
  }
});

test("source isolation and account verification: foreign platform and mismatched botId never misdeliver", async () => {
  const h = await createHarness({ config: { llm: { script: [{ content: "ok" }] } } });
  try {
    await h.send({ platform: "unknown-platform", botId: "app-1", text: "no adapter on this platform", id: "iso-1" });
    await h.send({ platform: "qq-official", botId: "other-bot-account", text: "botId mismatch", id: "iso-2" });
    await h.send({ sender: "app-1", text: "self message ignored", id: "iso-3" });
    assert.equal(h.host.sent.length, 0);
    assert.equal(h.adapter.sent.length, 0);
    assert.equal(h.ai.calls.length, 0);

    await h.send({ platform: "qq-official", botId: "app-1", text: "matching account works", id: "iso-4" });
    assert.equal(h.host.sent.length, 1);
    assert.equal(h.host.sent[0].platform, "qq-official");
  } finally {
    await h.dispose();
  }
});

test("module factory config passes through scenario runner and custom appId matches sandbox adapter", async () => {
  const customApp = await runScenario(
    {
      id: "SC-CUSTOM-APPID",
      given: {
        appId: "bot-app-42",
        modules: [{ module: "agent-command", config: { llm: { script: [{ content: "custom-app-ok" }] } } }],
      },
      when: [{ event: "message", type: "c2c", id: "m1", sender: "u1", content: "hi", channel: "dm-x" }],
      expect: { replies: [{ segments: [{ type: "text", text: "custom-app-ok" }], channel: "dm-x" }] },
    },
    { modules: SCENARIO_MODULES },
  );
  assert.equal(customApp.ok, true);
  assert.equal(customApp.actual[0].botId, "bot-app-42");
  assert.equal(customApp.actual[0].sender.id, "bot-app-42");
});
