// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { QQ_OFFICIAL_CAPABILITIES, toQQPayload } from "../src/index.ts";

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
    recall: false,
    edit: false,
    mediaUpload: false,
    maxTextLen: 2000,
    rateLimit: 5,
  });
});

test("toQQPayload renders structured face segments with a stable placeholder", () => {
  const payload = toQQPayload(
    message([
      { type: "text", text: "hi " },
      { type: "face", faceType: 4, faceId: "", ext: "a,b" },
      { type: "text", text: " and " },
      { type: "face", faceType: "smile" },
      { type: "face", faceType: undefined },
    ]),
  );
  assert.equal(payload.content, "hi [face:4] and [face:smile][face]");
  assert.equal(payload.content.includes("<faceType="), false);
});

test("toQQPayload strips or converts residual raw face markers in outbound text", () => {
  const valid = toQQPayload(
    message([
      { type: "text", text: 'model <faceType=9,ext="a,b"> output' },
      { type: "markdown", text: " **bold**" },
    ]),
  );
  assert.equal(valid.content, "model [face:9] output **bold**");
  assert.equal(valid.content.includes("<faceType="), false);
  const malformed = toQQPayload(
    message([{ type: "text", text: "bad <faceType= unclosed <faceType=2" }]),
  );
  assert.equal(malformed.content.includes("<faceType="), false);
  assert.ok(malformed.content.includes("[face]"));
  const adversarial = toQQPayload(
    message([
      { type: "face", faceType: "<faceType=4>" },
      { type: "text", text: "<faceType=" },
    ]),
  );
  assert.equal(adversarial.content.includes("<faceType="), false);
});

test("toQQPayload truncation is surrogate-safe and sanitizes lone surrogates", () => {
  const emoji = toQQPayload(message([{ type: "text", text: "😀😀" }]), { maxTextLen: 3 });
  assert.equal(emoji.content, "😀");
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji.content), false);
  assert.equal(toQQPayload(message([{ type: "text", text: "😀abc" }]), { maxTextLen: 1 }).content, "");
  assert.equal(toQQPayload(message([{ type: "text", text: "a😀bc" }]), { maxTextLen: 2 }).content, "a");
  const lone = toQQPayload(message([{ type: "text", text: "x\uD800y" }]));
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(lone.content), false);
  assert.ok(lone.content.includes("\uFFFD"));
});
