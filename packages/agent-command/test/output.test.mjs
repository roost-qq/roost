// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { redactSecrets, splitReply, toPlainText, truncateReply } from "../src/index.ts";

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

test("toPlainText preserves fenced code content verbatim and drops fence lines", () => {
  const input = "before\n```js\nconst x = **not bold**; // # not heading\n```\nafter *ok*";
  const out = toPlainText(input);
  assert.ok(out.includes("const x = **not bold**; // # not heading"));
  assert.ok(!out.includes("```"));
  assert.ok(!out.includes("js\n"));
  assert.ok(out.includes("before"));
  assert.ok(out.includes("after ok"));
});

test("toPlainText leaves plain text unchanged and keeps snake_case/hashtags", () => {
  const plain = "普通文本 with snake_case_name and 2*3=6 and #hashtag";
  assert.equal(toPlainText(plain), plain);
  assert.equal(toPlainText(""), "");
  assert.equal(toPlainText("## Heading"), "Heading");
  assert.equal(toPlainText("#hashtag"), "#hashtag");
});

test("splitReply returns single chunk for short text and empty list for empty text", () => {
  assert.deepEqual(splitReply("", 10), []);
  assert.deepEqual(splitReply("short", 10), ["short"]);
  assert.deepEqual(splitReply("exact", 5), ["exact"]);
});

test("splitReply prefers paragraph, newline and sentence boundaries and preserves all characters", () => {
  const paragraph = "first para\n\nsecond para\n\nthird";
  const chunks = splitReply(paragraph, 15);
  assert.deepEqual(chunks, ["first para\n\n", "second para\n\n", "third"]);
  assert.equal(chunks.join(""), paragraph);

  const lines = "line one\nline two\nline three";
  const lineChunks = splitReply(lines, 12);
  assert.ok(lineChunks.every((chunk) => chunk.length <= 12));
  assert.equal(lineChunks.join(""), lines);
  assert.ok(lineChunks[0].endsWith("\n"));

  const sentences = "你好。世界！再见？";
  const sentenceChunks = splitReply(sentences, 4);
  assert.deepEqual(sentenceChunks, ["你好。", "世界！", "再见？"]);
  assert.equal(sentenceChunks.join(""), sentences);
});

test("splitReply falls back to spaces then hard cut without losing characters", () => {
  const spaced = "alpha beta gamma delta";
  const chunks = splitReply(spaced, 12);
  assert.equal(chunks.join(""), spaced);
  assert.ok(chunks.every((chunk) => chunk.length <= 12));
  assert.equal(chunks[0], "alpha beta ");

  const noBreak = "abcdefghijklmnopqrstuvwxyz";
  const hard = splitReply(noBreak, 5);
  assert.deepEqual(hard, ["abcde", "fghij", "klmno", "pqrst", "uvwxy", "z"]);
  assert.equal(hard.join(""), noBreak);
});

test("splitReply never splits surrogate pairs or CJK characters and hard-cuts overlong fences", () => {
  const emoji = "😀😀😀😀😀";
  const chunks = splitReply(emoji, 3);
  assert.equal(chunks.join(""), emoji);
  for (const chunk of chunks) {
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(chunk), false);
  }
  assert.equal(chunks.length, 5);
  assert.ok(chunks.every((chunk) => chunk === "😀"));

  const fence = "```\nline one\nline two\nline three\n```\nafter";
  const fenceChunks = splitReply(fence, 14);
  assert.equal(fenceChunks.join(""), fence);
  assert.ok(fenceChunks.every((chunk) => chunk.length <= 14));
  const firstBoundaryInside = fenceChunks[0].length;
  assert.ok(firstBoundaryInside <= 14);
  assert.equal(fenceChunks[0].includes("line two"), false);
});

test("truncateReply enforces the limit with a marker and redactSecrets masks credentials", () => {
  const text = "a".repeat(50);
  const truncated = truncateReply(text, 20);
  assert.ok(truncated.length <= 20);
  assert.ok(truncated.endsWith("…（内容过长，已截断）"));
  assert.equal(truncateReply("short", 20), "short");
  assert.equal(truncateReply("abc", 3), "abc");

  const redacted = redactSecrets(
    "key=sk-abcdefghijklmnop Bearer tok123456 api_key=secret99 custom-secret",
    ["custom-secret"],
  );
  assert.ok(!redacted.includes("sk-abcdefghijklmnop"));
  assert.ok(!redacted.includes("tok123456"));
  assert.ok(!redacted.includes("secret99"));
  assert.ok(!redacted.includes("custom-secret"));
  assert.ok(redacted.includes("sk-***"));
  assert.ok(redacted.includes("Bearer ***"));
});
