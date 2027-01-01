// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_QQ_FACE_IMAGE_SIZE,
  QQ_FACE_ENCODE_PREFIX,
  QQ_FACE_IMAGE_MAX_ID,
  QQ_FACE_IMAGE_SIZE_MAX,
  QQ_FACE_IMAGE_SIZE_MIN,
  QQ_FACE_TABLE,
  buildQQMarkdownPayload,
  buildQQMarkdownPayloadDetailed,
  decodeFaceChars,
  encodeFaceMarks,
  escapeQQMarkdownText,
  faceIdByName,
  faceImageUrl,
  faceNameById,
  normalizeFaceImageSize,
  normalizeFaceTag,
  planFaceOutbound,
  qqFaceCodec,
  renderFaceInlineImage,
  renderQQMarkdownContent,
  renderQQMarkdownContentDetailed,
  stickerFaceNameFromExt,
  stripAllFaceMarks,
  systemFaceNameFromExt,
} from "../src/index.ts";

const GHOST_EXT = "eyJ0ZXh0Ijoi5bm954G1In0="; // {"text":"幽灵"}
const STICKER_EXT = "eyJ0ZXh0IjoiW+S8keaBr10ifQ=="; // {"text":"[休息]"}

test("face table resolves protocol ids by name, alias and trims input", () => {
  assert.equal(faceIdByName({ name: "幽灵" }), 187);
  assert.equal(faceIdByName({ name: "微笑" }), 14);
  assert.equal(faceIdByName({ name: "强" }), 76); // alias -> 赞
  assert.equal(faceIdByName({ name: "大兵" }), 29); // alias -> 悠闲
  assert.equal(faceIdByName({ name: "NO" }), 123);
  assert.equal(faceIdByName({ name: "OK" }), 124);
  assert.equal(faceIdByName({ name: "中！" }), 498);
  assert.equal(faceIdByName({ name: "中!" }), 498);
  assert.equal(faceIdByName({ name: " 微笑 " }), 14);
  assert.equal(faceIdByName({ name: "不存在的脸" }), undefined);
  assert.equal(faceIdByName({ name: "" }), undefined);
  assert.equal(faceIdByName({ name: "名".repeat(33) }), undefined);
});

test("faceNameById resolves primary names only and never invents names", () => {
  assert.equal(faceNameById({ id: 187 }), "幽灵");
  assert.equal(faceNameById({ id: 0 }), "惊讶");
  assert.equal(faceNameById({ id: 99999 }), undefined);
  assert.equal(faceNameById({ id: -1 }), undefined);
});

test("QQ face table is frozen factual data (system id space only)", () => {
  assert.equal(Object.isFrozen(QQ_FACE_TABLE), true);
  assert.equal(QQ_FACE_TABLE["幽灵"], 187);
  assert.equal(QQ_FACE_TABLE["惊讶"], 0);
});

test("systemFaceNameFromExt decodes the official base64 ext payload", () => {
  assert.equal(systemFaceNameFromExt({ ext: GHOST_EXT }), "幽灵");
  assert.equal(systemFaceNameFromExt({ ext: "e30=" }), undefined); // {}
  assert.equal(systemFaceNameFromExt({ ext: "!!!!" }), undefined); // invalid base64
  assert.equal(systemFaceNameFromExt({ ext: "W10=" }), undefined); // [] not object
  assert.equal(systemFaceNameFromExt({ ext: "eyJ0ZXh0IjogMTIzfQ==" }), undefined); // {"text": 123} non-string text
});

test("systemFaceNameFromExt rejects overlong, non-JSON and adversarial payloads", () => {
  assert.equal(systemFaceNameFromExt({ ext: "e30=".repeat(200) }), undefined); // > 512 chars
  // > 512 chars but structurally valid JSON (padded) — must still be rejected
  const padded = Buffer.from(JSON.stringify({ text: "幽灵" }) + " ".repeat(600)).toString("base64");
  assert.equal(systemFaceNameFromExt({ ext: padded }), undefined);
  assert.equal(systemFaceNameFromExt({ ext: "eyJ0ZXh0Ijoi5bm954G1WzEyM10iLCJ4IjoxfQ==" }), undefined); // 幽灵[123] wrong charset
  assert.equal(systemFaceNameFromExt({ ext: "eyJ0ZXh0IjoiPjwvc2NyaXB0PiJ9" }), undefined); // "</script>"
  assert.equal(systemFaceNameFromExt({ ext: "eyJ0ZXh0Ijoi5bm954G15ZGo5ZOBIde可以用J9" }), undefined);
  assert.equal(systemFaceNameFromExt({ ext: "eyJ0ZXh0Ijoi5bm954G1In" }), undefined); // truncated, invalid UTF-8 tail
});

test("stickerFaceNameFromExt decodes sticker names and strips brackets", () => {
  assert.equal(stickerFaceNameFromExt({ ext: STICKER_EXT }), "休息");
  assert.equal(stickerFaceNameFromExt({ ext: "eyJ0ZXh0Ijoi5bm954G1In0=" }), "幽灵"); // loose charset allowed
  assert.equal(stickerFaceNameFromExt({ ext: "eyJ0ZXh0IjoiPGltZz4ifQ==" }), undefined); // <img> rejected
  assert.equal(stickerFaceNameFromExt({ ext: "eyJ0ZXh0IjoiYVxuYiJ9" }), undefined); // control char rejected
});

test("stickerFaceNameFromExt rejects markup-reserved separators and invisible characters", () => {
  const extOf = (name) => Buffer.from(JSON.stringify({ text: name }), "utf8").toString("base64");
  // A `]` inside the name would break out of the `[表情包: ...]` mark and leave residue.
  assert.equal(stickerFaceNameFromExt({ ext: extOf("a]恶意") }), undefined);
  assert.equal(stickerFaceNameFromExt({ ext: extOf("a[恶意") }), undefined);
  // A nested canonical system mark must never survive inside a sticker name.
  assert.equal(stickerFaceNameFromExt({ ext: extOf("【表情: 微笑】") }), undefined);
  assert.equal(stickerFaceNameFromExt({ ext: extOf("前【恶】后") }), undefined);
  // Unicode line/paragraph separators, bidi controls and zero-width/invisible chars.
  assert.equal(stickerFaceNameFromExt({ ext: extOf("a\u2028b") }), undefined);
  assert.equal(stickerFaceNameFromExt({ ext: extOf("a\u2029b") }), undefined);
  assert.equal(stickerFaceNameFromExt({ ext: extOf("a\u202Eb") }), undefined);
  assert.equal(stickerFaceNameFromExt({ ext: extOf("a\u200Eb") }), undefined);
  assert.equal(stickerFaceNameFromExt({ ext: extOf("a\u200Bb") }), undefined);
  assert.equal(stickerFaceNameFromExt({ ext: extOf("a\uFEFFb") }), undefined);
  assert.equal(stickerFaceNameFromExt({ ext: extOf("a\u0000b") }), undefined);
  // Valid CJK names (without brackets) still decode fine.
  assert.equal(stickerFaceNameFromExt({ ext: extOf("猛男憨笑") }), "猛男憨笑");
});

test("normalizeFaceTag degrades malicious sticker ext names to the bare [表情包] mark", () => {
  const extOf = (name) => Buffer.from(JSON.stringify({ text: name }), "utf8").toString("base64");
  for (const evil of ["a]恶意", "【表情: 微笑】", "a\u202Eb", "x".repeat(13)]) {
    const segment = normalizeFaceTag({ faceType: 4, faceId: "0", ext: extOf(evil) });
    assert.equal(segment.kind, "sticker");
    assert.equal(segment.name, undefined);
    assert.equal(segment.display, "[表情包]");
    assert.equal(segment.display.includes(evil), false);
  }
});

test("normalizeFaceTag resolves system faces with ext as the authoritative name", () => {
  const segment = normalizeFaceTag({ faceType: 1, faceId: "187", ext: GHOST_EXT });
  assert.equal(segment.kind, "system");
  assert.equal(segment.name, "幽灵");
  assert.equal(segment.display, "【表情: 幽灵】");
  assert.equal(segment.faceType, 1);
  assert.equal(segment.faceId, "187");
  assert.equal(segment.ext, GHOST_EXT);
});

test("normalizeFaceTag falls back to the table by faceId when ext is missing", () => {
  const segment = normalizeFaceTag({ faceType: 1, faceId: "187" });
  assert.equal(segment.kind, "system");
  assert.equal(segment.name, "幽灵");
  const unknown = normalizeFaceTag({ faceType: 1, faceId: "999" });
  assert.equal(unknown.name, undefined);
  assert.equal(unknown.display, "【表情】");
  const emptyId = normalizeFaceTag({ faceType: 1, faceId: "" });
  assert.equal(emptyId.display, "【表情】");
});

test("normalizeFaceTag never maps sticker/super faces into the system table", () => {
  const sticker = normalizeFaceTag({ faceType: 4, faceId: "0", ext: STICKER_EXT });
  assert.equal(sticker.kind, "sticker");
  assert.equal(sticker.name, "休息");
  assert.equal(sticker.display, "[表情包: 休息]");
  // faceId="0" on a sticker must NOT become 惊讶
  const superFace = normalizeFaceTag({ faceType: 6, faceId: "0" });
  assert.equal(superFace.kind, "sticker");
  assert.equal(superFace.display, "[表情包]");
  assert.equal(superFace.name, undefined);
});

test("normalizeFaceTag degrades unknown, malformed and string faceTypes safely", () => {
  assert.deepEqual(
    { ...normalizeFaceTag({ faceType: 5 }), kind: "unknown", display: "[表情]" },
    { type: "face", faceType: 5, kind: "unknown", display: "[表情]" },
  );
  const stringType = normalizeFaceTag({ faceType: "smile" });
  assert.equal(stringType.kind, "unknown");
  assert.equal(stringType.display, "[表情]");
  assert.equal(normalizeFaceTag({}).kind, "unknown");
  const numericString = normalizeFaceTag({ faceType: "1", faceId: "187" });
  assert.equal(numericString.kind, "system");
  assert.equal(numericString.name, "幽灵");
});

test("normalizeFaceTag ignores non-string ext payloads instead of echoing them", () => {
  const segment = normalizeFaceTag({ faceType: 1, faceId: "187", ext: "not-base64!!" });
  assert.equal(segment.kind, "system");
  assert.equal(segment.name, "幽灵"); // falls back to the table
  assert.equal(segment.display, "【表情: 幽灵】");
});

test("encodeFaceMarks is a legacy alias that strips marks and never emits 0x14", () => {
  assert.equal(encodeFaceMarks({ text: "嗨【表情: 幽灵】" }), "嗨");
  assert.equal(encodeFaceMarks({ text: "【表情：微笑】【表情 :  微笑 】" }), "");
  assert.equal(encodeFaceMarks({ text: "【表情: 强】" }), "");
  assert.equal(encodeFaceMarks({ text: "嗨【表情: 幽灵】" }).includes("\u0014"), false);
});

test("encodeFaceMarks drops unknown names, stickers and truncated tails without residue", () => {
  assert.equal(encodeFaceMarks({ text: "a【表情: 不存在的脸】b" }), "ab");
  assert.equal(encodeFaceMarks({ text: "a[表情包: 休息]b[表情包]c" }), "abc");
  assert.equal(encodeFaceMarks({ text: "a【表情: 微" }), "a");
  assert.equal(encodeFaceMarks({ text: "plain" }), "plain");
  assert.equal(encodeFaceMarks({ text: "" }), "");
});

test("encodeFaceMarks never emits control characters and tolerates legacy 0x14 input", () => {
  const once = encodeFaceMarks({ text: "嗨【表情: 幽灵】" });
  assert.equal(encodeFaceMarks({ text: once }), once);
  assert.equal(encodeFaceMarks({ text: "嗨\u0014\u00bb" }), "嗨\u0014\u00bb");
});

test("stripAllFaceMarks removes every canonical mark (including bare) without encoding", () => {
  assert.equal(stripAllFaceMarks({ text: "a【表情: 幽灵】b[表情包: 休息]c[表情包]d【表情: 微" }), "abcd");
  assert.equal(stripAllFaceMarks({ text: "x【表情】y【表情: 不存在】z" }), "xyz");
});

test("decodeFaceChars restores canonical markup from legacy 0x14 pairs and keeps unknown ids", () => {
  assert.equal(decodeFaceChars({ text: "嗨\u0014\u00bb" }), "嗨【表情: 幽灵】");
  assert.equal(decodeFaceChars({ text: "a\u0014\u002fb" }), "a\u0014\u002fb");
  assert.equal(decodeFaceChars({ text: "plain" }), "plain");
  assert.equal(decodeFaceChars({ text: "【表情: 幽灵】" }), "【表情: 幽灵】");
});

test("qqFaceCodec strips instead of encoding and no longer declares native faces", () => {
  assert.equal(qqFaceCodec.platform, "qq-official");
  assert.equal(qqFaceCodec.supportsNativeFaces, false);
  assert.equal(qqFaceCodec.markdownSafe, false);
  assert.equal(qqFaceCodec.renderOutbound("hi 【表情: 幽灵】[表情包: 休息]"), "hi ");
  assert.equal(qqFaceCodec.renderOutbound("hi 【表情: 幽灵】").includes("\u0014"), false);
  assert.equal(qqFaceCodec.stripFaceMarks("hi 【表情: 幽灵】[表情包]"), "hi ");
  assert.equal(QQ_FACE_ENCODE_PREFIX, 0x14);
});

test("planFaceOutbound returns ordered text/face segments for canonical marks, aliases and colon variants", () => {
  assert.deepEqual(planFaceOutbound({ text: "嗨【表情: 幽灵】呀" }), [
    { kind: "text", text: "嗨" },
    { kind: "face", name: "幽灵", faceId: 187 },
    { kind: "text", text: "呀" },
  ]);
  assert.deepEqual(planFaceOutbound("【表情：强】【表情 :  OK 】"), [
    { kind: "face", name: "赞", faceId: 76 },
    { kind: "face", name: "好", faceId: 124 },
  ]);
  assert.deepEqual(planFaceOutbound({ text: "a【表情: 幽灵】【表情: 微笑】b" }), [
    { kind: "text", text: "a" },
    { kind: "face", name: "幽灵", faceId: 187 },
    { kind: "face", name: "微笑", faceId: 14 },
    { kind: "text", text: "b" },
  ]);
});

test("planFaceOutbound drops unknown names, stickers, partial tails and bare marks without residue", () => {
  assert.deepEqual(planFaceOutbound({ text: "a【表情: 不存在的脸】b[表情包: 休息]c[表情包]d【表情: 微" }), [
    { kind: "text", text: "abcd" },
  ]);
  assert.deepEqual(planFaceOutbound({ text: "x【表情】y【表情: 不存在的脸】z" }), [{ kind: "text", text: "xyz" }]);
  assert.deepEqual(planFaceOutbound({ text: "   " }), []);
  assert.deepEqual(planFaceOutbound({ text: "" }), []);
  assert.deepEqual(planFaceOutbound(null), []);
  assert.equal(planFaceOutbound({ text: "a【表情: 幽灵】b" }).some((s) => s.kind === "text" && /【表情|\[face:|<faceType/.test(s.text)), false);
});

test("planFaceOutbound cleans legacy [face:N] placeholders and raw <faceType=...> markup", () => {
  assert.deepEqual(planFaceOutbound({ text: "old [face:4] and [face] tail" }), [{ kind: "text", text: "old  and  tail" }]);
  assert.deepEqual(
    planFaceOutbound({ text: 'model <faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0="> output' }),
    [
      { kind: "text", text: "model " },
      { kind: "face", name: "幽灵", faceId: 187 },
      { kind: "text", text: " output" },
    ],
  );
  assert.deepEqual(planFaceOutbound({ text: "bad <faceType= unclosed <faceType=2" }), [{ kind: "text", text: "bad  unclosed 2" }]);
  assert.deepEqual(planFaceOutbound({ text: '<faceType=4,faceId="0">ok' }), [{ kind: "text", text: "ok" }]);
});

test("planFaceOutbound strips control characters and sanitizes lone surrogates while keeping newlines", () => {
  const plan = planFaceOutbound({ text: "a\u0014\u0000b\r\nc\td\uD800e" });
  assert.deepEqual(plan, [{ kind: "text", text: "ab\nc\td\uFFFDe" }]);
  assert.equal(planFaceOutbound({ text: "x\u0014\u00bby" }).every((s) => s.kind === "text" && !s.text.includes("\u0014")), true);
});

test("planFaceOutbound handles many consecutive faces and long text without losing order", () => {
  const text = `${"【表情: 幽灵】".repeat(20)}${"长".repeat(500)}`;
  const plan = planFaceOutbound({ text });
  assert.equal(plan.filter((s) => s.kind === "face").length, 20);
  const tail = plan[plan.length - 1];
  assert.equal(tail.kind, "text");
  assert.equal(tail.text.length, 500);
});

test("face image mapping helpers derive deterministic QFace URLs and normalize sizes", () => {
  assert.equal(faceImageUrl({ faceId: 14 }), "https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png");
  assert.equal(faceImageUrl(187), "https://koishi.js.org/QFace/assets/qq_emoji/187/png/187.png");
  assert.equal(faceImageUrl({ faceId: -1 }), undefined);
  assert.equal(faceImageUrl({ faceId: 1.5 }), undefined);
  assert.equal(faceImageUrl({ faceId: 100000 }), undefined);
  assert.equal(QQ_FACE_IMAGE_MAX_ID, 9999);
  assert.equal(DEFAULT_QQ_FACE_IMAGE_SIZE, 20);
  assert.equal(QQ_FACE_IMAGE_SIZE_MIN, 8);
  assert.equal(QQ_FACE_IMAGE_SIZE_MAX, 32);
});

test("normalizeFaceImageSize accepts integers 8-32 and rejects everything else", () => {
  assert.equal(normalizeFaceImageSize(8), 8);
  assert.equal(normalizeFaceImageSize(20), 20);
  assert.equal(normalizeFaceImageSize(32), 32);
  assert.equal(normalizeFaceImageSize("20"), 20);
  assert.equal(normalizeFaceImageSize(" 12 "), 12);
  assert.equal(normalizeFaceImageSize("002"), undefined);
  assert.equal(normalizeFaceImageSize(7), undefined);
  assert.equal(normalizeFaceImageSize(33), undefined);
  assert.equal(normalizeFaceImageSize(14.5), undefined);
  assert.equal(normalizeFaceImageSize("1e2"), undefined);
  assert.equal(normalizeFaceImageSize("20px"), undefined);
  assert.equal(normalizeFaceImageSize(""), undefined);
  assert.equal(normalizeFaceImageSize(null), undefined);
  assert.equal(normalizeFaceImageSize(undefined), undefined);
  assert.equal(normalizeFaceImageSize(-14), undefined);
});

test("escapeQQMarkdownText neutralizes markdown-structural characters", () => {
  assert.equal(escapeQQMarkdownText("a[b]c(d)e<f>g"), "a［b］c（d）e＜f＞g");
  assert.equal(escapeQQMarkdownText(""), "");
  assert.equal(escapeQQMarkdownText("plain 中文 !?#*_"), "plain 中文 !?#*_");
  assert.equal(escapeQQMarkdownText("![x](http://evil)").includes("![") || escapeQQMarkdownText("![x](http://evil)").includes("]("), false);
});

test("renderFaceInlineImage builds the QQ inline syntax from the fixed QFace host only", () => {
  assert.equal(
    renderFaceInlineImage({ faceId: 14, name: "微笑", sizePx: 20 }),
    "![微笑 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)",
  );
  assert.equal(
    renderFaceInlineImage({ faceId: 187, name: "幽[l]灵", sizePx: 14 }),
    "![幽［l］灵 #14px #14px](https://koishi.js.org/QFace/assets/qq_emoji/187/png/187.png)",
  );
  assert.equal(renderFaceInlineImage({ faceId: -1, name: "x", sizePx: 20 }), undefined);
  assert.equal(renderFaceInlineImage({ faceId: 14, name: "微笑", sizePx: 99 }), undefined);
});

test("renderQQMarkdownContent renders ordered segments and truncates without splitting syntax", () => {
  const segments = planFaceOutbound({ text: "前【表情: 微笑】中【表情: 幽灵】尾" });
  assert.equal(
    renderQQMarkdownContent({ segments, sizePx: 20, maxLen: 2000 }),
    "前![微笑 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)中![幽灵 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/187/png/187.png)尾",
  );
  // Budget 100 fits the first image but not the second: the second image is
  // skipped whole and the still-fitting text keeps rendering (063, no lost tail).
  const short = renderQQMarkdownContent({ segments, sizePx: 20, maxLen: 100 });
  assert.equal(short, "前![微笑 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)中尾");
  // Budget 60 fits text only: both images are skipped without partial syntax.
  const tiny = renderQQMarkdownContent({ segments, sizePx: 20, maxLen: 60 });
  assert.equal(tiny, "前中尾");
  assert.equal(renderQQMarkdownContent({ segments, sizePx: 20, maxLen: 0 }), "");
  assert.throws(() => renderQQMarkdownContent({ segments, sizePx: 99, maxLen: 100 }), /invalid face image size/);
});

test("buildQQMarkdownPayload passes msg_id/msg_seq through without touching content", () => {
  const payload = buildQQMarkdownPayload({ text: "【表情: 微笑】", msgId: "in-1", msgSeq: 3 });
  assert.deepEqual(payload, {
    msg_type: 2,
    markdown: { content: "![微笑 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)" },
    msg_id: "in-1",
    msg_seq: 3,
  });
  assert.equal("content" in payload, false);
});

test("escapeQQMarkdownText is idempotent and leaves non-structural punctuation untouched", () => {
  const once = escapeQQMarkdownText("a[b]c(d)e<f>g !?#*_`~");
  assert.equal(escapeQQMarkdownText(once), once);
  assert.ok(once.includes("!?#*_`~"));
});

test("renderQQMarkdownContent keeps the inline image intact when model text ends with an exclamation mark", () => {
  const segments = planFaceOutbound({ text: "哇!【表情: 微笑】" });
  const content = renderQQMarkdownContent({ segments, sizePx: 20, maxLen: 2000 });
  assert.equal(content, `哇!![微笑 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)`);
  assert.equal((content.match(/!\[/g) ?? []).length, 1);
});

test("renderQQMarkdownContent drops raw faceType markup from model text and keeps only the semantic face", () => {
  const segments = planFaceOutbound({ text: 'a<faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0=">b' });
  const content = renderQQMarkdownContent({ segments, sizePx: 20, maxLen: 2000 });
  assert.equal(content.includes("<faceType"), false);
  assert.ok(content.includes("![幽灵 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/187/png/187.png)"));
});

test("renderQQMarkdownContent renders aliases through the same faceId as canonical names", () => {
  const canonical = planFaceOutbound({ text: "【表情: 赞】" });
  const alias = planFaceOutbound({ text: "【表情：强 】" });
  assert.deepEqual(alias, canonical);
  const content = renderQQMarkdownContent({ segments: alias, sizePx: 20, maxLen: 2000 });
  assert.ok(content.includes("![赞 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/76/png/76.png)"));
});

test("renderQQMarkdownContent inlines many faces in one message without splitting", () => {
  const segments = planFaceOutbound({ text: "【表情: 微笑】".repeat(20) });
  const content = renderQQMarkdownContent({ segments, sizePx: 20, maxLen: 4000 });
  assert.equal((content.match(/!\[/g) ?? []).length, 20);
});

test("renderQQMarkdownContent returns an empty string for sticker-only or unknown-only input", () => {
  assert.equal(renderQQMarkdownContent({ segments: planFaceOutbound({ text: "[表情包: 休息]" }), sizePx: 20, maxLen: 200 }), "");
  assert.equal(renderQQMarkdownContent({ segments: planFaceOutbound({ text: "【表情: 不存在的脸】" }), sizePx: 20, maxLen: 200 }), "");
});

test("normalizeFaceImageSize accepts the exact boundary strings 8 and 32", () => {
  assert.equal(normalizeFaceImageSize("8"), 8);
  assert.equal(normalizeFaceImageSize("32"), 32);
  assert.equal(normalizeFaceImageSize("+8"), undefined);
  assert.equal(normalizeFaceImageSize("8 "), 8);
  assert.equal(normalizeFaceImageSize(0x10), 16);
});

test("faceImageUrl accepts the highest valid faceId and rejects anything above", () => {
  assert.equal(faceImageUrl({ faceId: 9999 }).includes("9999"), true);
  assert.equal(faceImageUrl({ faceId: 10000 }), undefined);
});

// --- 063: budget skip-and-continue + delivered-text consistency (#55-06) ---

const SMILE_IMAGE = "![微笑 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)";
const GHOST_IMAGE = "![幽灵 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/187/png/187.png)";

test("063: 1925 ASCII + face + tail renders the tail instead of dropping it behind the image", () => {
  const segments = planFaceOutbound({ text: `${"a".repeat(1925)}【表情: 微笑】尾` });
  const rendered = renderQQMarkdownContentDetailed({ segments, sizePx: 20, maxLen: 2000 });
  // Old behavior: the image (76 units) left only 75 and rendering stopped, losing 尾.
  assert.equal(rendered.content, `${"a".repeat(1925)}尾`);
  assert.equal(rendered.content.length, 1926);
  // Delivered text mirrors the wire content: no mark for the skipped image.
  assert.equal(rendered.deliveredText, `${"a".repeat(1925)}尾`);
});

test("063: the 1922 boundary sends the full 1999 units including image and tail", () => {
  const segments = planFaceOutbound({ text: `${"a".repeat(1922)}【表情: 微笑】尾` });
  const rendered = renderQQMarkdownContentDetailed({ segments, sizePx: 20, maxLen: 2000 });
  assert.equal(rendered.content, `${"a".repeat(1922)}${SMILE_IMAGE}尾`);
  assert.equal(rendered.content.length, 1999);
  assert.equal(rendered.deliveredText, `${"a".repeat(1922)}【表情: 微笑】尾`);
});

test("063: remaining 75/76/77 units switch between skip-image and image+tail deterministically", () => {
  const cases = [
    [1925, `${"a".repeat(1925)}尾`],
    [1924, `${"a".repeat(1924)}${SMILE_IMAGE}`],
    [1923, `${"a".repeat(1923)}${SMILE_IMAGE}尾`],
  ];
  for (const [prefixLen, expected] of cases) {
    const segments = planFaceOutbound({ text: `${"a".repeat(prefixLen)}【表情: 微笑】尾` });
    const rendered = renderQQMarkdownContentDetailed({ segments, sizePx: 20, maxLen: 2000 });
    assert.equal(rendered.content, expected, String(prefixLen));
    assert.equal(rendered.deliveredText, expected.replace(SMILE_IMAGE, "【表情: 微笑】"), String(prefixLen));
  }
});

test("063: multiple faces with a tight budget skip only the images that do not fit", () => {
  const segments = planFaceOutbound({ text: "【表情: 微笑】中【表情: 幽灵】尾" });
  const rendered = renderQQMarkdownContentDetailed({ segments, sizePx: 20, maxLen: 100 });
  // The first image fits (76 of 100); the second (77+76>100) is skipped and
  // the still-fitting text keeps rendering.
  assert.equal(rendered.content, `${SMILE_IMAGE}中尾`);
  assert.equal(rendered.deliveredText, "【表情: 微笑】中尾");
  const roomy = renderQQMarkdownContentDetailed({ segments, sizePx: 20, maxLen: 200 });
  assert.equal(roomy.content, `${SMILE_IMAGE}中${GHOST_IMAGE}尾`);
  assert.equal(roomy.deliveredText, "【表情: 微笑】中【表情: 幽灵】尾");
});

test("063: delivered text keeps raw markdown-structural characters that the wire escapes", () => {
  const segments = planFaceOutbound({ text: "a[b](c)<d>【表情: 微笑】尾" });
  const rendered = renderQQMarkdownContentDetailed({ segments, sizePx: 20, maxLen: 2000 });
  assert.equal(rendered.content.includes("［b］（c）＜d＞"), true);
  assert.equal(rendered.deliveredText, "a[b](c)<d>【表情: 微笑】尾");
  // The escaped text slice and the raw slice have identical code-unit counts.
  const wireTextOnly = rendered.content.replace(SMILE_IMAGE, "");
  assert.equal(wireTextOnly.length, rendered.deliveredText.replace("【表情: 微笑】", "").length);
});

test("063: a face image larger than the whole budget is skipped and text still renders", () => {
  const segments = planFaceOutbound({ text: "【表情: 微笑】尾" });
  const rendered = renderQQMarkdownContentDetailed({ segments, sizePx: 20, maxLen: 10 });
  assert.equal(rendered.content, "尾");
  assert.equal(rendered.deliveredText, "尾");
});

test("063: zero budget yields empty content and delivered text; surrogate tails stay well-formed", () => {
  const zero = renderQQMarkdownContentDetailed({ segments: planFaceOutbound({ text: "【表情: 微笑】" }), sizePx: 20, maxLen: 0 });
  assert.deepEqual(zero, { content: "", deliveredText: "" });
  const segments = planFaceOutbound({ text: `${"a".repeat(1998)}😀😀` });
  const rendered = renderQQMarkdownContentDetailed({ segments, sizePx: 20, maxLen: 2000 });
  // Budget 2000 cuts between the pair on the wire and mirrors it in delivered text.
  assert.equal(rendered.content.length, 2000);
  assert.equal(rendered.deliveredText.length, 2000);
  assert.equal(rendered.content.includes("😀"), true);
  assert.equal(rendered.deliveredText.includes("😀"), true);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(rendered.content), false);
});

test("063: buildQQMarkdownPayloadDetailed returns the payload plus the delivered text", () => {
  const built = buildQQMarkdownPayloadDetailed({ text: `${"a".repeat(1925)}【表情: 微笑】尾`, msgId: "in-1", msgSeq: 2 });
  assert.deepEqual(built.payload, {
    msg_type: 2,
    markdown: { content: `${"a".repeat(1925)}尾` },
    msg_id: "in-1",
    msg_seq: 2,
  });
  assert.equal(built.deliveredText, `${"a".repeat(1925)}尾`);
  assert.deepEqual(buildQQMarkdownPayload({ text: "hi 【表情: 微笑】" }).markdown.content, `hi ${SMILE_IMAGE}`);
  assert.throws(() => buildQQMarkdownPayloadDetailed({ text: "[表情包: 休息]" }), /empty content after face sanitization/);
});
