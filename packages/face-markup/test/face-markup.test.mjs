// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  createTextFaceCodec,
  isCleanupOnlyText,
  parseFaceMarks,
  renderFaceSegmentText,
  renderStickerFaceMark,
  renderSystemFaceMark,
  replaceFaceMarks,
  scanFaceMarkRanges,
  stripFaceMarks,
  stripLegacyFacePlaceholders,
} from "../src/index.ts";
import { extractSegmentsText } from "../../agent-core/src/index.ts";

test("parseFaceMarks recognizes canonical system marks with full/half colons and whitespace", () => {
  for (const text of ["【表情: 微笑】", "【表情：微笑】", "【表情:微笑】", "【表情 :  微笑 】"]) {
    const tokens = parseFaceMarks({ text });
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].kind, "system");
    assert.equal(tokens[0].name, "微笑");
  }
});

test("parseFaceMarks recognizes sticker marks with and without names", () => {
  assert.deepEqual(parseFaceMarks({ text: "[表情包: 休息]" }).map((t) => ({ kind: t.kind, name: t.name })), [
    { kind: "sticker", name: "休息" },
  ]);
  assert.deepEqual(parseFaceMarks({ text: "[表情包]" }).map((t) => ({ kind: t.kind, name: t.name })), [
    { kind: "sticker", name: undefined },
  ]);
  assert.deepEqual(parseFaceMarks({ text: "[表情包：休息]" })[0].name, "休息");
});

test("parseFaceMarks handles mixed text and multiple marks in document order", () => {
  const tokens = parseFaceMarks({ text: "a【表情: 幽灵】b[表情包]c【表情：笑哭】d" });
  assert.deepEqual(tokens.map((t) => t.kind), ["system", "sticker", "system"]);
  assert.deepEqual(tokens.map((t) => t.name), ["幽灵", undefined, "笑哭"]);
  assert.deepEqual(tokens.map((t) => t.raw), ["【表情: 幽灵】", "[表情包]", "【表情：笑哭】"]);
});

test("names longer than the budget are not recognized as marks", () => {
  const longName = "名".repeat(33);
  assert.equal(parseFaceMarks({ text: `【表情: ${longName}】` }).length, 0);
  assert.equal(parseFaceMarks({ text: `[表情包: ${"x".repeat(40)}]` }).length, 0);
});

test("stripFaceMarks removes system and sticker marks plus truncated tails without touching text", () => {
  assert.equal(stripFaceMarks({ text: "a【表情: 幽灵】b[表情包: 休息]c[表情包]d" }), "abcd");
  assert.equal(stripFaceMarks({ text: "前缀 【表情: 微" }), "前缀 ");
  assert.equal(stripFaceMarks({ text: "x[表情包: 休" }), "x");
  assert.equal(stripFaceMarks({ text: "plain text" }), "plain text");
  assert.equal(stripFaceMarks({ text: "" }), "");
});

test("replaceFaceMarks rebuilds text via replacer and drops truncated tails", () => {
  const out = replaceFaceMarks({
    text: "a【表情: 幽灵】b[表情包: 休息]c【表情: 微",
    replacer: (token) => (token.kind === "system" ? `<face:${token.name}>` : "<sticker>"),
  });
  assert.equal(out, "a<face:幽灵>b<sticker>c");
});

test("scanFaceMarkRanges covers full marks and truncated tails for splitters", () => {
  assert.deepEqual(scanFaceMarkRanges({ text: "ab【表情: 微笑】cd" }), [[2, 10]]);
  assert.deepEqual(scanFaceMarkRanges({ text: "ab【表情: 微" }), [[2, 8]]);
  assert.deepEqual(scanFaceMarkRanges({ text: "no marks" }), []);
});

test("isCleanupOnlyText detects chunks that sanitize to empty in every adapter", () => {
  assert.equal(isCleanupOnlyText("[face:1]"), true);
  assert.equal(isCleanupOnlyText("[face]"), true);
  assert.equal(isCleanupOnlyText("[face:187"), true); // truncated legacy placeholder
  assert.equal(isCleanupOnlyText('<faceType=1,faceId="187">'), true);
  assert.equal(isCleanupOnlyText("<faceType=1"), true);
  assert.equal(isCleanupOnlyText(" [face:1]\n "), true);
  assert.equal(isCleanupOnlyText("[face:1]tail"), false);
  assert.equal(isCleanupOnlyText("正文"), false);
  assert.equal(isCleanupOnlyText("【表情: 幽灵】"), false); // canonical marks are adapter-owned
  assert.equal(isCleanupOnlyText(""), false);
});

test("scanFaceMarkRanges covers legacy placeholders and raw faceType tags (closed and truncated)", () => {
  assert.deepEqual(scanFaceMarkRanges({ text: "ab[face:1]cd" }), [[2, 10]]);
  assert.deepEqual(scanFaceMarkRanges({ text: "ab[face:187" }), [[2, 11]]);
  assert.deepEqual(scanFaceMarkRanges({ text: "ab[face]cd" }), [[2, 8]]);
  assert.deepEqual(scanFaceMarkRanges({ text: "ab<faceType=1,faceId=\"187\">cd" }), [[2, 27]]);
  assert.deepEqual(scanFaceMarkRanges({ text: "ab<faceType=1" }), [[2, 13]]);
  // Canonical marks and removable markup ranges are reported together, sorted.
  assert.deepEqual(scanFaceMarkRanges({ text: "[face:1]【表情: 幽灵】<faceType=4>" }), [
    [0, 8],
    [8, 16],
    [16, 28],
  ]);
});

test("render helpers produce the canonical model-visible syntax", () => {
  assert.equal(renderSystemFaceMark({ name: "幽灵" }), "【表情: 幽灵】");
  assert.equal(renderStickerFaceMark({ name: "休息" }), "[表情包: 休息]");
  assert.equal(renderStickerFaceMark({}), "[表情包]");
  assert.equal(renderStickerFaceMark({ name: "" }), "[表情包]");
});

test("renderFaceSegmentText prefers display, then kind/name, and never leaks faceType digits", () => {
  assert.equal(renderFaceSegmentText({ type: "face", kind: "system", name: "微笑", display: "【表情: 幽灵】" }), "【表情: 幽灵】");
  assert.equal(renderFaceSegmentText({ type: "face", kind: "system", name: "微笑" }), "【表情: 微笑】");
  assert.equal(renderFaceSegmentText({ type: "face", kind: "system" }), "【表情】");
  assert.equal(renderFaceSegmentText({ type: "face", kind: "sticker", name: "休息" }), "[表情包: 休息]");
  assert.equal(renderFaceSegmentText({ type: "face", kind: "sticker" }), "[表情包]");
  assert.equal(renderFaceSegmentText({ type: "face", faceType: 5 }), "[表情]");
  assert.equal(renderFaceSegmentText({ type: "face", faceType: 187 }), "[表情]");
  assert.equal(renderFaceSegmentText({ type: "face" }), "[表情]");
  assert.equal(renderFaceSegmentText(null), "[表情]");
});

test("stripLegacyFacePlaceholders removes old [face:N] placeholders only", () => {
  assert.equal(stripLegacyFacePlaceholders({ text: "a[face:4]b[face]c" }), "abc");
  assert.equal(stripLegacyFacePlaceholders({ text: "no legacy" }), "no legacy");
  assert.equal(stripLegacyFacePlaceholders({ text: "[face:187]" }), "");
});

test("createTextFaceCodec is the generic no-native-faces fallback", () => {
  const codec = createTextFaceCodec({ platform: "text-only" });
  assert.equal(codec.platform, "text-only");
  assert.equal(codec.supportsNativeFaces, false);
  assert.equal(codec.renderOutbound("hi 【表情: 微笑】 [表情包] [face:4]"), "hi   ");
  assert.equal(codec.stripFaceMarks("hi 【表情: 微笑】"), "hi ");
});

test("second-platform fake codec works through the same contract and agent-core extraction (no QQ hardcode)", () => {
  // A hypothetical ":smile:" platform: implements FaceCodec with its own syntax
  // and a Unicode emoji fallback; no QQ table, no 0x14, no faceType.
  const EMOJI = { "微笑": "🙂", "幽灵": "👻" };
  const fakeCodec = {
    platform: "fake-emoji",
    supportsNativeFaces: false,
    markdownSafe: true,
    renderOutbound: (text) =>
      replaceFaceMarks({ text, replacer: (token) =>
        token.kind === "system" && token.name !== undefined && EMOJI[token.name] !== undefined
          ? EMOJI[token.name]
          : "",
      }).replace(/\[face(?::[^\]]*)?\]/g, ""),
    stripFaceMarks: (text) => stripFaceMarks({ text }),
  };
  const inbound = extractSegmentsText([
    { type: "text", text: "看到 " },
    { type: "face", kind: "system", name: "微笑", display: "【表情: 微笑】" },
    { type: "face", kind: "sticker", name: "休息", display: "[表情包: 休息]" },
  ]);
  assert.equal(inbound, "看到 【表情: 微笑】[表情包: 休息]");
  assert.equal(fakeCodec.renderOutbound(inbound), "看到 🙂");
  assert.equal(fakeCodec.renderOutbound("【表情: 不存在】[表情包]"), "");
  assert.equal(fakeCodec.renderOutbound("hi"), "hi");
  // markdown-safe channels keep using the same contract without control chars
  assert.equal(fakeCodec.renderOutbound(inbound).includes("\u0014"), false);
});
