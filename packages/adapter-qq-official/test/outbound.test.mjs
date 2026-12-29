// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { QQ_OFFICIAL_CAPABILITIES, toQQPayload } from "../dist/index.js";

function message(segments) {
  return {
    id: "m1",
    platform: "qq-official",
    botId: "app-1",
    channel: { id: "c1", type: "private" },
    sender: { id: "u1" },
    segments,
    timestamp: 1,
  };
}

test("toQQPayload concatenates text and markdown segments with msg_type 0", () => {
  const payload = toQQPayload(
    message([
      { type: "text", text: "hello " },
      { type: "markdown", text: "**world**" },
      { type: "text", text: "!" },
    ]),
  );
  assert.deepEqual(payload, { content: "hello **world**!", msg_type: 0 });
});

test("toQQPayload maps reply segments to msg_id and ignores other segments", () => {
  const payload = toQQPayload(
    message([
      { type: "reply", messageId: "incoming-1" },
      { type: "mention", userId: "u2" },
      { type: "image", url: "https://example.test/a.png" },
      { type: "text", text: "answer" },
    ]),
  );
  assert.deepEqual(payload, { content: "answer", msg_type: 0, msg_id: "incoming-1" });
});

test("toQQPayload preserves empty content and supports optional truncation", () => {
  assert.deepEqual(toQQPayload(message([])), { content: "", msg_type: 0 });
  const truncated = toQQPayload(message([{ type: "text", text: "abcdef" }]), { maxTextLen: 3 });
  assert.equal(truncated.content, "abc");
});

test("QQ_OFFICIAL_CAPABILITIES declares first-stage text capabilities", () => {
  assert.deepEqual(QQ_OFFICIAL_CAPABILITIES, {
    markdown: false,
    buttons: false,
    recall: true,
    edit: false,
    mediaUpload: false,
    maxTextLen: 2000,
    rateLimit: 5,
  });
});
