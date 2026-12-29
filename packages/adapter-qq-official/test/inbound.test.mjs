// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeDispatch } from "../dist/index.js";

const CTX = { appId: "app-1", now: () => 1_700_000_000_000 };

test("GROUP_AT_MESSAGE_CREATE normalizes into a group text message", () => {
  const message = normalizeDispatch(
    "GROUP_AT_MESSAGE_CREATE",
    {
      id: "msg-g-1",
      group_openid: "group-openid-1",
      content: " hello group ",
      timestamp: 1_700_000_000_123,
      author: { member_openid: "member-1" },
    },
    CTX,
  );
  assert.deepEqual(message, {
    id: "msg-g-1",
    platform: "qq-official",
    botId: "app-1",
    channel: { id: "group-openid-1", type: "group" },
    sender: { id: "member-1" },
    segments: [{ type: "text", text: " hello group " }],
    timestamp: 1_700_000_000_123,
  });
});

test("C2C_MESSAGE_CREATE normalizes into a private text message", () => {
  const message = normalizeDispatch(
    "C2C_MESSAGE_CREATE",
    {
      id: "msg-p-1",
      content: "hi private",
      timestamp: 1_700_000_000_456,
      author: { user_openid: "user-openid-1" },
    },
    CTX,
  );
  assert.deepEqual(message, {
    id: "msg-p-1",
    platform: "qq-official",
    botId: "app-1",
    channel: { id: "user-openid-1", type: "private" },
    sender: { id: "user-openid-1" },
    segments: [{ type: "text", text: "hi private" }],
    timestamp: 1_700_000_000_456,
  });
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
