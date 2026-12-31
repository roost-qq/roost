// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildReplyMessage,
  extractSegmentsText,
  redactSecrets,
  replaceLoneSurrogates,
  splitReply,
  toPlainText,
  truncateCodePoints,
  truncateReply,
} from "../src/index.ts";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("toPlainText downgrades headings, emphasis, lists, links, images, quotes, tables and HTML", () => {
  const input = [
    "# Title #",
    "**bold** *italic* __under__ _em_ ~~strike~~ `code *x*`",
    "- item one",
    "2. ordered item",
    "> quoted **text**",
    "[docs](https://example.com/a) and ![alt](https://example.com/i.png)",
    "| A | B |",
    "| --- | --- |",
    "| 1 | 2 |",
    "<span>safe</span> <!-- hidden -->",
  ].join("\n");
  const out = toPlainText(input);
  assert.ok(out.includes("Title"));
  assert.ok(!out.includes("#"));
  assert.ok(out.includes("bold italic under em strike code *x*"));
  assert.ok(out.includes("- item one"));
  assert.ok(out.includes("2. ordered item"));
  assert.ok(out.includes("quoted text"));
  assert.ok(out.includes("docs (https://example.com/a)"));
  assert.ok(out.includes("alt (https://example.com/i.png)"));
  assert.ok(out.includes("A | B"));
  assert.ok(out.includes("1 | 2"));
  assert.ok(!out.includes("| --- |"));
  assert.ok(out.includes("safe"));
  assert.ok(!out.includes("<span>"));
  assert.ok(!out.includes("hidden"));
});

test("toPlainText preserves fenced code verbatim, plain text unchanged and non-strings empty", () => {
  const input = "before\n```js\nconst x = **not bold**; // # not heading\n```\nafter *ok*";
  const out = toPlainText(input);
  assert.ok(out.includes("const x = **not bold**; // # not heading"));
  assert.ok(!out.includes("```"));
  assert.ok(out.includes("after ok"));
  const plain = "普通文本 with snake_case_name and 2*3=6 and #hashtag";
  assert.equal(toPlainText(plain), plain);
  assert.equal(toPlainText(""), "");
  assert.equal(toPlainText(undefined), "");
  assert.equal(toPlainText(42), "");
  assert.equal(toPlainText("#hashtag"), "#hashtag");
});

test("splitReply prefers paragraph, newline, sentence and space boundaries with lossless join", () => {
  assert.deepEqual(splitReply("", 10), []);
  assert.deepEqual(splitReply("short", 10), ["short"]);
  assert.deepEqual(splitReply("exact", 5), ["exact"]);
  const paragraph = "first para\n\nsecond para\n\nthird";
  const chunks = splitReply(paragraph, 15);
  assert.deepEqual(chunks, ["first para\n\n", "second para\n\n", "third"]);
  assert.equal(chunks.join(""), paragraph);
  const lines = "line one\nline two\nline three";
  const lineChunks = splitReply(lines, 12);
  assert.ok(lineChunks.every((chunk) => chunk.length <= 12));
  assert.equal(lineChunks.join(""), lines);
  assert.equal(splitReply("你好。世界！再见？", 4).join(""), "你好。世界！再见？");
  const spaced = "alpha beta gamma delta";
  assert.equal(splitReply(spaced, 12).join(""), spaced);
  assert.deepEqual(splitReply("abcdefghijklmnopqrstuvwxyz", 5), ["abcde", "fghij", "klmno", "pqrst", "uvwxy", "z"]);
});

test("splitReply never splits surrogate pairs or CRLF and preserves all characters", () => {
  const emoji = "😀😀😀😀😀";
  const chunks = splitReply(emoji, 3);
  assert.equal(chunks.join(""), emoji);
  assert.equal(chunks.length, 5);
  for (const chunk of chunks) {
    assert.equal(LONE_SURROGATE.test(chunk), false);
    assert.equal(chunk, "😀");
  }
  const crlf = "aaa\r\nbbb\r\nccc";
  const crlfChunks = splitReply(crlf, 5);
  assert.equal(crlfChunks.join(""), crlf);
  for (const chunk of crlfChunks) assert.equal(chunk.includes("\r") && !chunk.includes("\n"), false);
  const fence = "```\nline one\nline two\nline three\n```\nafter";
  const fenceChunks = splitReply(fence, 14);
  assert.equal(fenceChunks.join(""), fence);
  assert.ok(fenceChunks.every((chunk) => chunk.length <= 14));
  assert.equal(fenceChunks[0].includes("line two"), false);
});

test("truncateReply enforces limits on Unicode boundaries and never leaves lone surrogates", () => {
  const text = "a".repeat(50);
  const truncated = truncateReply(text, 20);
  assert.ok(truncated.length <= 20);
  assert.ok(truncated.endsWith("…（内容过长，已截断）"));
  assert.equal(truncateReply("short", 20), "short");
  assert.equal(truncateReply("abc", 3), "abc");

  const emoji = truncateReply("😀😀😀😀😀", 5);
  assert.ok(emoji.length <= 5);
  assert.equal(LONE_SURROGATE.test(emoji), false);
  assert.equal(truncateReply("😀abc", 1), "");
  assert.equal(LONE_SURROGATE.test(truncateReply("😀abc", 1)), false);
  assert.equal(truncateReply("a😀bc", 2), "a");
  assert.equal(truncateReply("😀abc", 2), "😀");
});

test("replaceLoneSurrogates and truncateCodePoints are well-formed and code-point bounded", () => {
  const mixed = "ok\uD83D\uDE00bad\uD800tail\uDC00";
  const safe = replaceLoneSurrogates(mixed);
  assert.equal(LONE_SURROGATE.test(safe), false);
  assert.ok(safe.includes("😀"));
  assert.equal(safe.includes("\uFFFD"), true);
  const bounded = truncateCodePoints("😀😀😀😀", 2);
  assert.equal(bounded, "😀😀");
  assert.equal([...truncateCodePoints("a😀b😀c", 4)].length, 4);
  assert.equal(LONE_SURROGATE.test(truncateCodePoints("x\uD800y", 3)), false);
});

test("redactSecrets masks configured secrets and credential shapes", () => {
  const redacted = redactSecrets(
    "key=sk-abcdefghijklmnop Bearer tok123456 api_key=secret99 password=pw custom-secret",
    ["custom-secret"],
  );
  assert.ok(!redacted.includes("sk-abcdefghijklmnop"));
  assert.ok(!redacted.includes("tok123456"));
  assert.ok(!redacted.includes("secret99"));
  assert.ok(!redacted.includes("pw"));
  assert.ok(!redacted.includes("custom-secret"));
  assert.ok(redacted.includes("sk-***"));
  assert.ok(redacted.includes("Bearer ***"));
  assert.equal(redactSecrets("plain text", []), "plain text");
});

test("buildReplyMessage builds structured reply and text segments and copies the channel", () => {
  const source = {
    id: "in-1",
    platform: "qq-official",
    botId: "app1",
    channel: { id: "g1", type: "group" },
    sender: { id: "u1" },
    segments: [{ type: "face", faceType: 4 }],
    timestamp: 1,
  };
  const reply = buildReplyMessage({ source, botId: "app1", text: "hi", quote: true, id: "out-1", timestamp: 9 });
  assert.deepEqual(reply, {
    id: "out-1",
    platform: "qq-official",
    botId: "app1",
    channel: { id: "g1", type: "group" },
    sender: { id: "app1", role: "owner" },
    segments: [
      { type: "reply", messageId: "in-1" },
      { type: "text", text: "hi" },
    ],
    timestamp: 9,
  });
  assert.notEqual(reply.channel, source.channel);
  const unquoted = buildReplyMessage({ source, botId: "", text: "hi", quote: false, id: "out-2", timestamp: 10 });
  assert.deepEqual(unquoted.segments, [{ type: "text", text: "hi" }]);
  assert.equal(unquoted.sender.id, "bot");
  const emptySource = buildReplyMessage({
    source: { ...source, id: "" },
    botId: "app1",
    text: "hi",
    quote: true,
    id: "out-3",
    timestamp: 11,
  });
  assert.deepEqual(emptySource.segments, [{ type: "text", text: "hi" }]);
});

test("segment helpers render face segments as canonical markup and ignore unsupported segments", () => {
  assert.equal(
    extractSegmentsText([
      { type: "text", text: "hi " },
      { type: "face", faceType: 1, faceId: "187", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
      { type: "mention", userId: "u2" },
      { type: "image", url: "https://example.test/a.png" },
      { type: "markdown", text: " **x**" },
    ]),
    "hi 【表情: 幽灵】 **x**",
  );
  assert.equal(
    extractSegmentsText([
      { type: "face", kind: "system", name: "微笑" },
      { type: "face", kind: "sticker", name: "休息" },
      { type: "face", kind: "sticker" },
      { type: "face", kind: "unknown" },
      { type: "face", faceType: 4 },
    ]),
    "【表情: 微笑】[表情包: 休息][表情包][表情][表情]",
  );
  assert.equal(extractSegmentsText(null), "");
  assert.equal(extractSegmentsText([null, 3, { type: "text", text: 5 }]), "");
});

test("splitReply never cuts a canonical face mark in half", () => {
  const mark = "【表情: 幽灵】";
  const text = `${"a".repeat(10)}${mark}${"b".repeat(10)}`;
  for (const maxLen of [8, 12, 15, 16]) {
    const chunks = splitReply(text, maxLen);
    assert.equal(chunks.join(""), text);
    for (const chunk of chunks) {
      assert.equal(/【表情(?:(?!】)[\s\S])*$/.test(chunk), false, `chunk ${JSON.stringify(chunk)} ends with a cut mark`);
    }
  }
  const tight = splitReply("abcdef【表情: 微笑】ghijkl", 8);
  assert.deepEqual(tight, ["abcdef", "【表情: 微笑】", "ghijkl"]);
  const leading = splitReply(`【表情: 幽灵】${"x".repeat(20)}`, 10);
  assert.equal(leading.join("").startsWith("【表情: 幽灵】"), true);
});

test("truncateReply backs off to a mark boundary instead of cutting inside a mark", () => {
  assert.equal(truncateReply("abc【表情: 微笑】def", 5), "abc");
  assert.equal(truncateReply("abc【表情: 微笑】def", 100), "abc【表情: 微笑】def");
});
