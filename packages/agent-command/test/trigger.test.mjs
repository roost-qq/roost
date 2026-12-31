// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { decideTrigger, extractMessageText } from "../src/index.ts";
import { makeMessage, textMessage } from "./helpers.mjs";

const group = (text, overrides = {}) =>
  textMessage(text, { channel: { id: "g1", type: "group" }, ...overrides });

test("QQ official group text-only message triggers as implicit mention by default", () => {
  const result = decideTrigger(group("你好"), {});
  assert.deepEqual(result, { triggered: true, reason: "mention", content: "你好" });
});

test("non-QQ group requires a real mention segment and ignores mentions of others", () => {
  const base = { platform: "telegram", channel: { id: "g1", type: "group" } };
  assert.deepEqual(decideTrigger(group("hello", base), {}), { triggered: false, reason: "none", content: "" });
  const other = group("hello", { ...base, segments: [{ type: "mention", userId: "other" }, { type: "text", text: "hello" }] });
  assert.equal(decideTrigger(other, {}).triggered, false);
  const real = group("hello", { ...base, segments: [{ type: "mention", userId: "app1" }, { type: "text", text: " hello" }] });
  assert.deepEqual(decideTrigger(real, {}), { triggered: true, reason: "mention", content: "hello" });
});

test("prefix strips exactly once and keeps body; bare prefix yields empty content", () => {
  assert.deepEqual(decideTrigger(textMessage("!hello"), { prefixes: ["!"] }), {
    triggered: true,
    reason: "prefix",
    content: "hello",
  });
  assert.deepEqual(decideTrigger(textMessage("!!hello"), { prefixes: ["!"] }), {
    triggered: true,
    reason: "prefix",
    content: "!hello",
  });
  assert.deepEqual(decideTrigger(textMessage("!"), { prefixes: ["!"] }), {
    triggered: true,
    reason: "prefix",
    content: "",
  });
});

test("keyword trigger strips the first occurrence once and keeps the rest", () => {
  const result = decideTrigger(textMessage("please ping then ping"), { keywords: ["ping"] });
  assert.equal(result.triggered, true);
  assert.equal(result.reason, "keyword");
  assert.equal(result.content, "please  then ping");
});

test("priority: command > prefix > mention > keyword > private direct > passthrough", () => {
  const msg = group("!ping hi", { segments: [{ type: "mention", userId: "app1" }, { type: "text", text: "!ping hi" }] });
  assert.equal(decideTrigger(msg, { prefixes: ["!"], keywords: ["ping"] }).reason, "prefix");
  assert.equal(decideTrigger(textMessage("/reset"), { prefixes: ["/"] }).reason, "command");
  const telegramGroup = group("ping hi", { platform: "telegram" });
  assert.equal(decideTrigger(telegramGroup, { keywords: ["ping"] }).reason, "keyword");
  const priv = textMessage("hello", { channel: { id: "c1", type: "private" } });
  assert.equal(decideTrigger(priv, { keywords: ["hello"] }).reason, "keyword");
  assert.equal(decideTrigger(priv, {}).reason, "private");
});

test("privateDirect can be disabled; group passthrough always/off semantics", () => {
  const priv = textMessage("hello", { channel: { id: "c1", type: "private" } });
  assert.equal(decideTrigger(priv, { privateDirect: false }).triggered, false);
  assert.equal(decideTrigger(priv, { privateDirect: false, prefixes: ["!"] }).triggered, false);

  assert.deepEqual(decideTrigger(group("chatter", { platform: "telegram" }), { groupPassthrough: "always" }), {
    triggered: true,
    reason: "passthrough",
    content: "chatter",
  });
  assert.deepEqual(decideTrigger(group("!chatter"), { groupPassthrough: "off" }), {
    triggered: false,
    reason: "group-off",
    content: "",
  });
  assert.equal(decideTrigger(priv, { groupPassthrough: "off" }).triggered, true);
});

test("self and bot messages are ignored to prevent reply loops", () => {
  assert.deepEqual(decideTrigger(textMessage("hi", { sender: { id: "app1" } }), {}), {
    triggered: false,
    reason: "self",
    content: "",
  });
  assert.equal(decideTrigger(textMessage("hi", { sender: { id: "bot" } }), {}).reason, "self");
  assert.equal(decideTrigger(textMessage("hi", { sender: { id: "helper" } }), {}, { id: "helper" }).reason, "self");
});

test("mention can be disabled and mention segments for other users do not trigger", () => {
  assert.equal(decideTrigger(group("hello"), { mention: false }).triggered, false);
  const msg = group("hello", { segments: [{ type: "mention", userId: "someone" }, { type: "text", text: "hello" }] });
  assert.equal(decideTrigger(msg, { mention: false }).triggered, false);
  assert.equal(extractMessageText({ segments: [{ type: "text", text: "a" }, { type: "markdown", text: "b" }] }), "ab");
  assert.equal(extractMessageText(makeMessage({ segments: [{ type: "image", url: "x" }] })), "");
});

test("extractMessageText renders face segments as canonical markup without legacy placeholders", () => {
  assert.equal(
    extractMessageText(
      makeMessage({
        segments: [
          { type: "text", text: "hi " },
          { type: "face", faceType: 1, faceId: "187", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
          { type: "face", kind: "sticker", name: "休息", display: "[表情包: 休息]" },
          { type: "mention", userId: "u2" },
          { type: "markdown", text: " **x**" },
        ],
      }),
    ),
    "hi 【表情: 幽灵】[表情包: 休息] **x**",
  );
  assert.equal(
    extractMessageText(makeMessage({ segments: [{ type: "face", faceType: 4 }] })),
    "[表情]",
  );
  assert.equal(extractMessageText(makeMessage({ segments: [{ type: "face", faceType: 4 }] })).includes("[face:"), false);
  const triggered = decideTrigger(
    textMessage("x", {
      channel: { id: "g1", type: "group" },
      segments: [{ type: "face", kind: "system", name: "微笑", display: "【表情: 微笑】" }, { type: "text", text: " 你好" }],
    }),
    {},
  );
  assert.deepEqual(triggered, { triggered: true, reason: "mention", content: "【表情: 微笑】 你好" });
});
