// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeDispatch } from "../src/index.ts";

const CTX = { appId: "app-1", now: () => 1_700_000_000_000 };

test("GROUP_AT_MESSAGE_CREATE and C2C_MESSAGE_CREATE normalize into group and private text messages", () => {
  const cases = [
    {
      event: "GROUP_AT_MESSAGE_CREATE",
      data: {
        id: "msg-g-1",
        group_openid: "group-openid-1",
        content: " hello group ",
        timestamp: 1_700_000_000_123,
        author: { member_openid: "member-1" },
      },
      expected: {
        id: "msg-g-1",
        platform: "qq-official",
        botId: "app-1",
        channel: { id: "group-openid-1", type: "group" },
        sender: { id: "member-1" },
        segments: [{ type: "text", text: " hello group " }],
        timestamp: 1_700_000_000_123,
      },
    },
    {
      event: "C2C_MESSAGE_CREATE",
      data: {
        id: "msg-p-1",
        content: "hi private",
        timestamp: 1_700_000_000_456,
        author: { user_openid: "user-openid-1" },
      },
      expected: {
        id: "msg-p-1",
        platform: "qq-official",
        botId: "app-1",
        channel: { id: "user-openid-1", type: "private" },
        sender: { id: "user-openid-1" },
        segments: [{ type: "text", text: "hi private" }],
        timestamp: 1_700_000_000_456,
      },
    },
  ];
  for (const item of cases) {
    assert.deepEqual(normalizeDispatch(item.event, item.data, CTX), item.expected);
  }
});

test("normalizeDispatch ignores unsupported events", () => {
  assert.equal(normalizeDispatch("AT_MESSAGE_CREATE", { id: "x" }, CTX), null);
  assert.equal(normalizeDispatch("READY", { session_id: "s" }, CTX), null);
  assert.equal(normalizeDispatch("GROUP_AT_MESSAGE_CREATE", null, CTX)?.segments[0].text, "");
});

test("normalizeDispatch keeps empty content and falls back to ctx.now()", () => {
  const group = normalizeDispatch(
    "GROUP_AT_MESSAGE_CREATE",
    { id: "msg-g-2", group_openid: "g2", author: { member_openid: "m2" } },
    CTX,
  );
  assert.equal(group.segments[0].text, "");
  assert.equal(group.timestamp, 1_700_000_000_000);

  const direct = normalizeDispatch(
    "C2C_MESSAGE_CREATE",
    { id: "msg-p-2", content: "", author: { user_openid: "u2" } },
    CTX,
  );
  assert.equal(direct.segments[0].text, "");
  assert.equal(direct.timestamp, 1_700_000_000_000);
});

test("normalizeDispatch parses face markup into ordered structured segments", () => {
  const message = normalizeDispatch(
    "GROUP_AT_MESSAGE_CREATE",
    {
      id: "msg-face-1",
      group_openid: "g1",
      content: 'hi <faceType=4,faceId="",ext="a,b"> mid <faceType=5> end <faceType=smile>',
      author: { member_openid: "m1" },
    },
    CTX,
  );
  assert.deepEqual(message.segments, [
    { type: "text", text: "hi " },
    { type: "face", faceType: 4, faceId: "", ext: "a,b", kind: "sticker", display: "[表情包]" },
    { type: "text", text: " mid " },
    { type: "face", faceType: 5, kind: "unknown", display: "[表情]" },
    { type: "text", text: " end " },
    { type: "face", faceType: "smile", kind: "unknown", display: "[表情]" },
  ]);
});

test("system faces resolve the authoritative ext name and never leak raw markup into text", () => {
  const message = normalizeDispatch(
    "GROUP_AT_MESSAGE_CREATE",
    {
      id: "msg-face-3",
      group_openid: "g1",
      content: 'hi <faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0=">!',
      author: { member_openid: "m1" },
    },
    CTX,
  );
  assert.deepEqual(message.segments, [
    { type: "text", text: "hi " },
    {
      type: "face",
      faceType: 1,
      faceId: "187",
      ext: "eyJ0ZXh0Ijoi5bm954G1In0=",
      kind: "system",
      name: "幽灵",
      display: "【表情: 幽灵】",
    },
    { type: "text", text: "!" },
  ]);
  assert.equal(JSON.stringify(message.segments).includes("<faceType="), false);
});

test("sticker faces take the ext name and never consult the system face table", () => {
  const message = normalizeDispatch(
    "C2C_MESSAGE_CREATE",
    {
      id: "msg-face-4",
      content: '<faceType=4,faceId="",ext="eyJ0ZXh0IjoiW+S8keaBr10ifQ=="> <faceType=6,faceId="0">',
      author: { user_openid: "u1" },
    },
    CTX,
  );
  assert.deepEqual(message.segments, [
    {
      type: "face",
      faceType: 4,
      faceId: "",
      ext: "eyJ0ZXh0IjoiW+S8keaBr10ifQ==",
      kind: "sticker",
      name: "休息",
      display: "[表情包: 休息]",
    },
    { type: "text", text: " " },
    { type: "face", faceType: 6, faceId: "0", kind: "sticker", display: "[表情包]" },
  ]);
  // faceId="0" on a sticker must not degrade into 惊讶
  assert.equal(JSON.stringify(message.segments).includes("惊讶"), false);
});

test("adversarial ext payloads degrade without echoing the raw string", () => {
  const longExt = "e30=".repeat(200);
  const message = normalizeDispatch(
    "C2C_MESSAGE_CREATE",
    {
      id: "msg-face-5",
      content: `<faceType=1,faceId="187",ext="${longExt}"><faceType=4,faceId="",ext="not-base64!!">`,
      author: { user_openid: "u1" },
    },
    CTX,
  );
  assert.deepEqual(message.segments, [
    { type: "face", faceType: 1, faceId: "187", ext: longExt, kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
    { type: "face", faceType: 4, faceId: "", ext: "not-base64!!", kind: "sticker", display: "[表情包]" },
  ]);
});

test("face parser supports quotes with commas, escaped quotes, single quotes and attribute order", () => {
  const message = normalizeDispatch(
    "C2C_MESSAGE_CREATE",
    {
      id: "msg-face-2",
      content: "<faceType=7,ext=\"x,\\\"y\\\",z\",faceId='id-1'>tail",
      author: { user_openid: "u1" },
    },
    CTX,
  );
  assert.deepEqual(message.segments, [
    { type: "face", faceType: 7, ext: 'x,"y",z', faceId: "id-1", kind: "unknown", display: "[表情]" },
    { type: "text", text: "tail" },
  ]);
});

test("malformed and unclosed face markup is preserved as text without crashing or losing characters", () => {
  const malformed = [
    "<faceType=",
    "<faceType=4",
    "<faceType=>",
    "<faceType=4,faceId=\"unclosed>",
    "<faceType=4,faceId>",
    "<faceType=4,ext=\"a\"junk>",
    "<faceType=4,<faceType=5>",
    "a < b > c",
  ];
  for (const content of malformed) {
    const message = normalizeDispatch("C2C_MESSAGE_CREATE", { id: "m", content, author: { user_openid: "u" } }, CTX);
    const text = message.segments.map((segment) => (segment.type === "text" ? segment.text : `[face:${segment.faceType}]`)).join("");
    if (content === "<faceType=4,<faceType=5>") {
      assert.deepEqual(message.segments, [
        { type: "text", text: "<faceType=4," },
        { type: "face", faceType: 5, kind: "unknown", display: "[表情]" },
      ]);
    } else {
      assert.deepEqual(message.segments, [{ type: "text", text: content }]);
    }
    assert.equal(typeof text, "string");
  }
  const huge = `${"x".repeat(5000)}<faceType=4>${"<faceType=".repeat(200)}${"y".repeat(5000)}`;
  const message = normalizeDispatch("C2C_MESSAGE_CREATE", { id: "m", content: huge, author: { user_openid: "u" } }, CTX);
  assert.equal(message.segments.some((segment) => segment.type === "face" && segment.faceType === 4), true);
  assert.equal(message.segments.some((segment) => segment.type === "text" && segment.text.includes("<faceType=")), true);
});
