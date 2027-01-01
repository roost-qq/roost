// SPDX-License-Identifier: MPL-2.0
// Task 044: multimodal request serialization, vision negotiation and
// data-URL redaction. All offline: no fetch, no filesystem.
import test from "node:test";
import assert from "node:assert/strict";
import { redactText } from "../src/errors.ts";
import { normalizeConfig } from "../src/config.ts";
import { prepareRequest } from "../src/request.ts";
import { baseConfig } from "./helpers.mjs";

const DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function resolvedConfig(overrides = {}) {
  return normalizeConfig(baseConfig(overrides));
}

test("text-only requests keep byte-identical bodies (044 regression guard)", () => {
  const request = { messages: [{ role: "user", content: "hi" }] };
  const prepared = prepareRequest({ config: resolvedConfig(), request, stream: false });
  const body = JSON.parse(prepared.body);
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
  assert.equal("parts" in body.messages[0], false);
  assert.equal("vision" in body, false);
});

test("multimodal parts serialize into OpenAI-compatible content arrays and strip `parts`", () => {
  const request = {
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "看图", parts: [{ type: "image_url", imageUrl: { url: DATA_URL }, alt: "[图片: a.png]" }] },
    ],
  };
  const body = JSON.parse(prepareRequest({ config: resolvedConfig(), request, stream: false }).body);
  assert.deepEqual(body.messages[0], { role: "system", content: "sys" });
  assert.deepEqual(body.messages[1], {
    role: "user",
    content: [
      { type: "text", text: "看图" },
      { type: "image_url", image_url: { url: DATA_URL } },
    ],
  });
});

test("vision off replaces every image part with its alt placeholder (never silent drop)", () => {
  const request = {
    messages: [
      {
        role: "user",
        content: "看",
        parts: [
          { type: "image_url", imageUrl: { url: DATA_URL }, alt: "[图片: b.png]" },
          { type: "text", text: "附文" },
        ],
      },
    ],
  };
  const body = JSON.parse(prepareRequest({ config: resolvedConfig({ vision: "off" }), request, stream: false }).body);
  assert.deepEqual(body.messages[0].content, [
    { type: "text", text: "看" },
    { type: "text", text: "[图片: b.png]" },
    { type: "text", text: "附文" },
  ]);
  // Default alt kicks in instead of dropping the part.
  const noAlt = { role: "user", content: "", parts: [{ type: "image_url", imageUrl: { url: DATA_URL } }] };
  const body2 = JSON.parse(prepareRequest({ config: resolvedConfig({ vision: "off" }), request: { messages: [noAlt] }, stream: false }).body);
  assert.deepEqual(body2.messages[0].content, [
    { type: "text", text: "[图片]（当前模型不具备视觉能力，未显示该图片）" },
  ]);
});

test("parts without images collapse back into plain text content", () => {
  const request = { messages: [{ role: "user", content: "前文", parts: [{ type: "text", text: "附文" }] }] };
  const body = JSON.parse(prepareRequest({ config: resolvedConfig(), request, stream: false }).body);
  assert.deepEqual(body.messages[0], { role: "user", content: "前文\n附文" });
});

test("multimodal validation is fail-closed and bounded", () => {
  const config = resolvedConfig();
  const cases = [
    // Remote URLs are refused outright: only self-contained data URLs.
    { messages: [{ role: "user", content: "", parts: [{ type: "image_url", imageUrl: { url: "https://evil.test/x.png" } }] }] },
    { messages: [{ role: "user", content: "", parts: [{ type: "image_url", imageUrl: { url: "data:text/html;base64,AAAA" } }] }] },
    { messages: [{ role: "user", content: "", parts: [{ type: "image_url" }] }] },
    { messages: [{ role: "user", content: "", parts: [{ type: "weird", text: "x" }] }] },
    { messages: [{ role: "user", content: "", parts: [{ type: "text", text: 42 }] }] },
    { messages: [{ role: "user", content: "", parts: [{ type: "text", text: "x".repeat(200_001) }] }] },
    { messages: [{ role: "user", content: "", parts: "nope" }] },
    { messages: [{ role: "user", content: "", parts: Array.from({ length: 13 }, () => ({ type: "text", text: "x" })) }] },
  ];
  for (const request of cases) {
    assert.throws(() => prepareRequest({ config, request, stream: false }), /invalid request/, JSON.stringify(request).slice(0, 60));
  }
});

test("vision config accepts auto/off and rejects everything else", () => {
  assert.equal(resolvedConfig({ vision: "auto" }).vision, "auto");
  assert.equal(resolvedConfig({ vision: "off" }).vision, "off");
  assert.equal(resolvedConfig({}).vision, "auto");
  assert.throws(() => resolvedConfig({ vision: "on" }), /vision/);
  assert.throws(() => resolvedConfig({ vision: 1 }), /vision/);
});

test("redactText strips data URLs from any error surface (R-009)", () => {
  const leaked = `request failed: ${DATA_URL} (see body)`;
  const redacted = redactText(leaked, []);
  assert.equal(redacted.includes("iVBORw0KGgo"), false);
  assert.ok(redacted.includes("data:***redacted***"));
  // Short base64 fragments (not data URLs) are untouched.
  assert.equal(redactText("plain dGVzdA== text", []), "plain dGVzdA== text");
});
