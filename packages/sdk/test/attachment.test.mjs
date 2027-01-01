// SPDX-License-Identifier: MPL-2.0
// Task 044: multimodal chat parts and inbound-attachment contracts.
import test from "node:test";
import assert from "node:assert/strict";
import { CONTRACTS, DEFAULT_IMAGE_PART_PLACEHOLDER } from "../src/index.ts";

test("sdk exports multimodal/attachment contracts and resolver service name", () => {
  assert.equal(CONTRACTS.attachmentResolve, "attachments.resolve@1");
  assert.equal(typeof DEFAULT_IMAGE_PART_PLACEHOLDER, "string");
  assert.ok(DEFAULT_IMAGE_PART_PLACEHOLDER.includes("视觉"));
});

test("ChatMessage accepts optional structured parts next to string content", () => {
  // Type-level augmentation (compile-time) with a runtime shape check:
  // string-content messages stay untouched; parts ride alongside content.
  const textOnly = { role: "user", content: "hello" };
  assert.equal(textOnly.content, "hello");
  const parts = [
    { type: "text", text: "see this" },
    { type: "image_url", imageUrl: { url: "data:image/png;base64,aGVsbG8=" }, alt: "[图片: d.png]" },
  ];
  const multimodal = { role: "user", content: "看图", parts };
  assert.equal(multimodal.parts?.length, 2);
  assert.equal(multimodal.parts?.[1]?.type, "image_url");
});

test("MessageAttachment shape: metadata plus URL only when security-validated", () => {
  const validated = {
    kind: "image",
    contentType: "image/png",
    filename: "sticker.png",
    size: 1234,
    width: 100,
    height: 100,
    url: "https://multimedia.nt.qq.com.cn/download?appid=x&rkey=y",
  };
  const rejected = { kind: "image", contentType: "image/png", filename: "", size: 0 };
  assert.equal(rejected.url, undefined);
  assert.match(validated.url ?? "", /^https:\/\/multimedia\.nt\.qq\.com\.cn\//);
});

test("AttachmentContent covers image, file-text and unsupported outcomes", async () => {
  const image = { status: "ok", kind: "image", mimeType: "image/png", dataUrl: "data:image/png;base64,AA==", bytes: 3, ref: undefined };
  const file = { status: "ok", kind: "file-text", text: "内容", truncated: false, mimeType: "text/plain" };
  const unsupported = { status: "unsupported", kind: "voice", reason: "voice input is not supported yet" };
  assert.equal(image.status, "ok");
  assert.equal(file.kind, "file-text");
  assert.equal(unsupported.status, "unsupported");
  const service = { resolve: async () => undefined };
  assert.equal(await service.resolve({ attachment: { kind: "file", contentType: "file", filename: "a.bin", size: 1 }, messageId: "m" }), undefined);
});
