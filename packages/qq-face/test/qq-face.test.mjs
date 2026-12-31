// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  QQ_FACE_ENCODE_PREFIX,
  QQ_FACE_TABLE,
  decodeFaceChars,
  encodeFaceMarks,
  faceIdByName,
  faceNameById,
  normalizeFaceTag,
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

test("encodeFaceMarks maps canonical system marks to 0x14+faceId and tolerates colon/whitespace variants", () => {
  assert.deepEqual([...encodeFaceMarks({ text: "嗨【表情: 幽灵】" })].map((c) => c.codePointAt(0).toString(16)), ["55e8", "14", "bb"]);
  assert.deepEqual(
    [...encodeFaceMarks({ text: "【表情：微笑】【表情 :  微笑 】" })].map((c) => c.codePointAt(0)),
    [0x14, 14, 0x14, 14],
  );
  assert.deepEqual([...encodeFaceMarks({ text: "【表情: 强】" })].map((c) => c.codePointAt(0)), [0x14, 76]);
});

test("encodeFaceMarks drops unknown names, stickers and truncated tails without residue", () => {
  assert.equal(encodeFaceMarks({ text: "a【表情: 不存在的脸】b" }), "ab");
  assert.equal(encodeFaceMarks({ text: "a[表情包: 休息]b[表情包]c" }), "abc");
  assert.equal(encodeFaceMarks({ text: "a【表情: 微" }), "a");
  assert.equal(encodeFaceMarks({ text: "plain" }), "plain");
  assert.equal(encodeFaceMarks({ text: "" }), "");
});

test("encodeFaceMarks is idempotent over already-encoded text", () => {
  const once = encodeFaceMarks({ text: "嗨【表情: 幽灵】" });
  assert.equal(encodeFaceMarks({ text: once }), once);
  assert.equal(encodeFaceMarks({ text: "嗨\u0014\u00bb" }), "嗨\u0014\u00bb");
});

test("stripAllFaceMarks removes every canonical mark without encoding", () => {
  assert.equal(stripAllFaceMarks({ text: "a【表情: 幽灵】b[表情包: 休息]c[表情包]d【表情: 微" }), "abcd");
});

test("decodeFaceChars restores canonical markup from 0x14 pairs and keeps unknown ids", () => {
  assert.equal(decodeFaceChars({ text: "嗨\u0014\u00bb" }), "嗨【表情: 幽灵】");
  assert.equal(decodeFaceChars({ text: "a\u0014\u002fb" }), "a\u0014\u002fb");
  assert.equal(decodeFaceChars({ text: "plain" }), "plain");
  assert.equal(decodeFaceChars({ text: encodeFaceMarks({ text: "【表情: 幽灵】" }) }), "【表情: 幽灵】");
});

test("qqFaceCodec declares QQ capabilities and encodes/strips through the same contract", () => {
  assert.equal(qqFaceCodec.platform, "qq-official");
  assert.equal(qqFaceCodec.supportsNativeFaces, true);
  assert.equal(qqFaceCodec.markdownSafe, false);
  assert.equal(qqFaceCodec.renderOutbound("hi 【表情: 幽灵】[表情包: 休息]"), "hi \u0014\u00bb");
  assert.equal(qqFaceCodec.stripFaceMarks("hi 【表情: 幽灵】[表情包]"), "hi ");
  assert.equal(QQ_FACE_ENCODE_PREFIX, 0x14);
});
