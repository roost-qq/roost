// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  QQ_FACE_ENCODE_PREFIX,
  QQ_FACE_IMAGE_ALLOWED_HOSTS,
  QQ_FACE_IMAGE_MAX_ID,
  QQ_FACE_TABLE,
  decodeFaceChars,
  encodeFaceMarks,
  faceIdByName,
  faceImageFileName,
  faceImageUrl,
  faceNameById,
  normalizeFaceTag,
  planFaceOutbound,
  qqFaceCodec,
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

test("face image mapping helpers derive deterministic QFace URLs and safe file names", () => {
  assert.equal(faceImageUrl({ faceId: 14 }), "https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png");
  assert.equal(faceImageUrl(187), "https://koishi.js.org/QFace/assets/qq_emoji/187/png/187.png");
  assert.equal(faceImageUrl({ faceId: -1 }), undefined);
  assert.equal(faceImageUrl({ faceId: 1.5 }), undefined);
  assert.equal(faceImageUrl({ faceId: 100000 }), undefined);
  assert.equal(faceImageFileName({ faceId: 14 }), "14.png");
  assert.equal(faceImageFileName({ faceId: 14, mime: "image/jpeg" }), "14.jpg");
  assert.equal(faceImageFileName({ faceId: -3 }), undefined);
  assert.deepEqual([...QQ_FACE_IMAGE_ALLOWED_HOSTS], ["koishi.js.org", "qzonestyle.gtimg.cn"]);
  assert.equal(QQ_FACE_IMAGE_MAX_ID, 9999);
});
