// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFtsQuery,
  buildLikeTerms,
  buildSnippet,
  detectFts5,
  escapeLike,
  extractSearchTerms,
  normalizeForFts,
} from "../src/index.ts";
import { appendInput, expectRejects, openRaw, openServiceDirect, startMessages, withTempDir } from "./helpers.mjs";

test("search supports keywords, Chinese substrings and multi-term AND with bounded hits", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      await service.append(appendInput({ externalId: "s1", content: "hello world 你好世界 聊天记录归档" }));
      await service.append(appendInput({ externalId: "s2", content: "HELLO again" }));
      await service.append(appendInput({ externalId: "s3", content: "完全无关的内容" }));
      const keyword = await service.search({ scopeId: "scope-a", query: "hello" });
      assert.equal(keyword.length, 2);
      assert.ok(keyword.every((hit) => hit.message.content.toLowerCase().includes("hello")));
      assert.ok(keyword.every((hit) => typeof hit.snippet === "string" && hit.snippet.length > 0));
      assert.ok(keyword.every((hit) => hit.rank === null || typeof hit.rank === "number"));
      const chinese = await service.search({ scopeId: "scope-a", query: "你好" });
      assert.equal(chinese.length, 1);
      assert.equal(chinese[0].message.externalId, "s1");
      assert.ok(chinese[0].snippet.includes("你好"));
      const chineseLong = await service.search({ scopeId: "scope-a", query: "聊天记录" });
      assert.equal(chineseLong.length, 1);
      const multi = await service.search({ scopeId: "scope-a", query: "hello 世界" });
      assert.equal(multi.length, 1);
      assert.equal(multi[0].message.externalId, "s1");
      const none = await service.search({ scopeId: "scope-a", query: "hello 不存在" });
      assert.equal(none.length, 0);
      const mode = (await service.stats({ scopeId: "scope-a" })).searchMode;
      assert.ok(mode === "fts5" || mode === "like");
    } finally {
      await ctx.dispose();
    }
  });
});

test("FTS query construction neutralizes quotes, operators, wildcards and SQL-like payloads", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      await service.append(appendInput({ externalId: "inj", content: "hello world normal message" }));
      const payloads = [
        '"hello"',
        'hello OR world',
        'NEAR(hello world)',
        'hello*',
        '-hello',
        'hello:world',
        'content:hello',
        '"); DROP TABLE messages; --',
        "'; DELETE FROM messages; --",
        'AND OR NOT ^ ( ) { } [ ]',
        '""""',
        "\\",
        "hello\x00world",
        "🔥 emoji",
      ];
      for (const query of payloads) {
        const hits = await service.search({ scopeId: "scope-a", query });
        assert.ok(Array.isArray(hits), `query should not throw: ${query}`);
      }
      assert.equal((await service.stats()).count, 1);
      const quoted = await service.search({ scopeId: "scope-a", query: '"hello"' });
      assert.equal(quoted.length, 1);
      const raw = openRaw(dir);
      try {
        const table = raw.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages'");
        assert.ok(table);
        assert.equal(raw.get("SELECT COUNT(*) AS count FROM messages").count, 1);
      } finally {
        raw.close();
      }
    } finally {
      await ctx.dispose();
    }
  });
});

test("empty, punctuation-only and oversized queries are safe and bounded", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      await service.append(appendInput({ content: "alpha beta" }));
      for (const query of ["", "   ", "!!!", "\t\n"]) {
        assert.deepEqual(await service.search({ scopeId: "scope-a", query }), []);
      }
      const long = "alpha ".repeat(1000) + "x".repeat(2000);
      const hits = await service.search({ scopeId: "scope-a", query: long });
      assert.ok(Array.isArray(hits));
      assert.equal(buildFtsQuery(""), null);
      assert.equal(buildFtsQuery("!!! ???"), null);
      assert.deepEqual(extractSearchTerms("a b a b"), ["a", "b"]);
      assert.ok(extractSearchTerms("x".repeat(1000)).every((term) => term.length <= 64));
      assert.ok(extractSearchTerms("a b c d e f g h i j k l m n o p q r s t u v w x y z").length <= 16);
      assert.equal(normalizeForFts("你好a"), "你 好 a");
    } finally {
      await ctx.dispose();
    }
  });
});

test("limit, offset and before cursors are validated, clamped and stable", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      const base = Date.now();
      for (let index = 0; index < 6; index += 1) {
        await service.append(appendInput({ externalId: `p-${index}`, content: `paging item ${index}`, createdAt: base + index }));
      }
      const page1 = await service.list({ scopeId: "scope-a", limit: 2 });
      const page2 = await service.list({ scopeId: "scope-a", limit: 2, before: page1[page1.length - 1].seq });
      const page3 = await service.list({ scopeId: "scope-a", limit: 2, before: page2[page2.length - 1].seq });
      const ids = [...page1, ...page2, ...page3].map((entry) => entry.externalId);
      assert.deepEqual(ids, ["p-5", "p-4", "p-3", "p-2", "p-1", "p-0"]);
      assert.equal(new Set(ids).size, 6);
      assert.equal((await service.list({ scopeId: "scope-a" })).length, 6);
      const s0 = await service.search({ scopeId: "scope-a", query: "paging", limit: 2, offset: 0 });
      const s1 = await service.search({ scopeId: "scope-a", query: "paging", limit: 2, offset: 2 });
      const s2 = await service.search({ scopeId: "scope-a", query: "paging", limit: 2, offset: 4 });
      const sIds = [...s0, ...s1, ...s2].map((hit) => hit.message.externalId);
      assert.equal(sIds.length, 6);
      assert.equal(new Set(sIds).size, 6);
      for (const bad of [0, -1, 1.5, Number.NaN, "5"]) {
        await expectRejects(service.list({ scopeId: "scope-a", limit: bad }), /limit must be a positive integer/);
        await expectRejects(service.search({ scopeId: "scope-a", query: "paging", limit: bad }), /limit must be a positive integer/);
      }
      await expectRejects(service.search({ scopeId: "scope-a", query: "paging", offset: -1 }), /offset/);
      await expectRejects(service.list({ scopeId: "scope-a", before: 0 }), /before/);
    } finally {
      await ctx.dispose();
    }
  });
});

test("search limit is clamped to 200", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      for (let index = 0; index < 205; index += 1) {
        await service.append(appendInput({ content: `bulk row ${index}` }));
      }
      const hits = await service.search({ scopeId: "scope-a", query: "bulk", limit: 999 });
      assert.equal(hits.length, 200);
      assert.equal((await service.search({ scopeId: "scope-a", query: "bulk" })).length, 50);
    } finally {
      await ctx.dispose();
    }
  });
});

test("scope isolation is enforced and cross-scope queries require explicit allScopes", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      const base = Date.now();
      await service.append(appendInput({ scopeId: "scope-a", externalId: "a1", content: "shared keyword alpha", senderId: "u1", platform: "local" }));
      await service.append(appendInput({ scopeId: "scope-b", externalId: "b1", content: "shared keyword beta", senderId: "u2", platform: "qq", botId: "qq-bot", createdAt: base + 2000 }));
      await service.append(appendInput({ scopeId: "scope-b", externalId: "b2", content: "shared keyword gamma", senderId: "u2", platform: "qq", botId: "qq-bot", direction: "out", createdAt: base + 3000 }));
      assert.deepEqual((await service.list({ scopeId: "scope-a" })).map((e) => e.externalId), ["a1"]);
      assert.deepEqual((await service.list({ scopeId: "scope-b" })).map((e) => e.externalId), ["b2", "b1"]);
      assert.deepEqual((await service.search({ scopeId: "scope-a", query: "shared" })).map((h) => h.message.externalId), ["a1"]);
      assert.deepEqual((await service.search({ scopeId: "scope-b", query: "shared" })).map((h) => h.message.externalId).sort(), ["b1", "b2"]);
      await expectRejects(service.list({}), /scopeId is required/);
      await expectRejects(service.search({ query: "shared" }), /scopeId is required/);
      assert.equal((await service.list({ allScopes: true })).length, 3);
      assert.equal((await service.search({ allScopes: true, query: "shared" })).length, 3);
      assert.equal((await service.list({ allScopes: true, platform: "qq" })).length, 2);
      assert.equal((await service.list({ allScopes: true, botId: "qq-bot" })).length, 2);
      assert.equal((await service.list({ scopeId: "scope-b", senderId: "u2", direction: "out" })).length, 1);
      assert.equal((await service.list({ allScopes: true, from: base + 2000, to: base + 2500 })).length, 1);
      assert.equal((await service.list({ scopeId: "scope-a", platform: "qq" })).length, 0);
      await expectRejects(service.list({ scopeId: "" }), /scopeId/);
      await expectRejects(service.search({ scopeId: "scope-a", query: "shared", direction: "sideways" }), /direction/);
    } finally {
      await ctx.dispose();
    }
  });
});

test("snippets are bounded, control-free and redact URLs, data URIs, long tokens and secrets", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir, { secrets: ["topsecret-value"] });
    try {
      const url = "https://signed.example/path?token=abc123";
      const dataUri = "data:image/png;base64," + "Q".repeat(90);
      const longToken = "Z".repeat(80);
      const content = `marker ${url} ${dataUri} ${longToken} topsecret-value ` + "x".repeat(300);
      await service.append(appendInput({ content }));
      const hits = await service.search({ scopeId: "scope-a", query: "marker" });
      assert.equal(hits.length, 1);
      const snippet = hits[0].snippet;
      assert.ok(snippet.includes("marker"));
      assert.ok(!snippet.includes("signed.example"));
      assert.ok(!snippet.includes("token=abc123"));
      assert.ok(!snippet.includes("data:image"));
      assert.ok(!snippet.includes("Q".repeat(20)));
      assert.ok(!snippet.includes(longToken));
      assert.ok(!snippet.includes("topsecret-value"));
      assert.ok([...snippet].length <= 160);
      assert.equal(/[\u0000-\u001f]/.test(snippet), false);
      assert.equal(hits[0].message.content, content);
      const unit = buildSnippet("abc\n\nsecret https://x.test/a " + "k".repeat(70), ["abc"], ["abc"]);
      assert.ok(!unit.includes("https://"));
      assert.ok(!unit.includes("k".repeat(70)));
      assert.ok([...unit].length <= 160);
    } finally {
      await ctx.dispose();
    }
  });
});

test("deleteScope and deleteMessage remove rows, attachments and FTS entries without residue", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      await service.append(appendInput({ scopeId: "scope-a", externalId: "a1", content: "unique-token-a", attachments: [{ kind: "image", filename: "a.png" }] }));
      await service.append(appendInput({ scopeId: "scope-a", externalId: "a2", content: "unique-token-a2" }));
      const b = await service.append(appendInput({ scopeId: "scope-b", externalId: "b1", content: "unique-token-b", attachments: [{ kind: "file", filename: "b.txt" }] }));
      assert.equal((await service.search({ allScopes: true, query: "unique" })).length, 3);
      const removed = await service.deleteScope("scope-a");
      assert.equal(removed.scopeId, "scope-a");
      assert.equal(removed.deletedMessages, 2);
      assert.equal(removed.deletedAttachments, 1);
      assert.equal((await service.search({ scopeId: "scope-a", query: "unique" })).length, 0);
      assert.equal((await service.search({ scopeId: "scope-b", query: "unique" })).length, 1);
      const raw = openRaw(dir);
      try {
        assert.equal(raw.get("SELECT COUNT(*) AS count FROM messages").count, 1);
        assert.equal(raw.get("SELECT COUNT(*) AS count FROM message_attachments").count, 1);
        assert.equal(raw.get("SELECT COUNT(*) AS count FROM messages_fts").count, 1);
      } finally {
        raw.close();
      }
      assert.equal(await service.deleteMessage(b.entry.id), true);
      assert.equal(await service.deleteMessage(b.entry.id), false);
      assert.equal(await service.deleteMessage("missing-id"), false);
      assert.equal((await service.stats()).count, 0);
      const rawAfter = openRaw(dir);
      try {
        assert.equal(rawAfter.get("SELECT COUNT(*) AS count FROM messages_fts").count, 0);
        assert.equal(rawAfter.get("SELECT COUNT(*) AS count FROM message_attachments").count, 0);
      } finally {
        rawAfter.close();
      }
    } finally {
      await ctx.dispose();
    }
  });
});

test("LIKE fallback works without FTS5 and setupMessagesFts backfills existing rows", async () => {
  await withTempDir(async (dir) => {
    const first = openServiceDirect(dir, { ftsAvailable: false });
    try {
      assert.equal((await first.service.stats()).searchMode, "like");
      await first.service.append(appendInput({ externalId: "l1", content: "fallback keyword 中文搜索" }));
      await first.service.append(appendInput({ externalId: "l2", content: "fallback other" }));
      const hits = await first.service.search({ scopeId: "scope-a", query: "中文" });
      assert.equal(hits.length, 1);
      assert.equal(hits[0].rank, null);
      assert.equal((await first.service.search({ scopeId: "scope-a", query: "fallback keyword" })).length, 1);
      assert.equal((await first.service.search({ scopeId: "scope-a", query: "%" })).length, 0);
      assert.equal((await first.service.search({ scopeId: "scope-a", query: "_" })).length, 0);
      assert.equal(escapeLike("50%_\\x"), "50\\%\\_\\\\x");
      assert.deepEqual(buildLikeTerms("a%b"), ["a", "b"]);
      const raw = first.db;
      const ftsTable = raw.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'");
      assert.equal(ftsTable, undefined);
      const removed = await first.service.deleteScope("scope-a");
      assert.equal(removed.deletedMessages, 2);
    } finally {
      await first.cleanup();
    }
    const second = openServiceDirect(dir);
    try {
      assert.equal((await second.service.stats()).searchMode, "fts5");
      assert.equal((await second.service.stats()).count, 0);
    } finally {
      await second.cleanup();
    }
  });
});

test("setupMessagesFts backfills rows written while FTS was unavailable", async () => {
  await withTempDir(async (dir) => {
    const first = openServiceDirect(dir, { ftsAvailable: false });
    try {
      await first.service.append(appendInput({ externalId: "old1", content: "legacy archived 旧记录" }));
      await first.service.append(appendInput({ externalId: "old2", content: "another legacy row" }));
    } finally {
      await first.cleanup();
    }
    const second = openServiceDirect(dir);
    try {
      assert.equal((await second.service.stats()).searchMode, "fts5");
      assert.equal((await second.service.stats()).count, 2);
      assert.equal((await second.service.search({ scopeId: "scope-a", query: "旧记录" })).length, 1);
      assert.equal((await second.service.search({ scopeId: "scope-a", query: "legacy" })).length, 2);
    } finally {
      await second.cleanup();
    }
  });
});

test("detectFts5 reports capability from the host SQLite build", () => {
  assert.equal(detectFts5({ exec() { throw new Error("no fts5"); } }), false);
  assert.equal(detectFts5({ exec() {} }), true);
  assert.equal(detectFts5({ exec(sql) { if (sql.startsWith("CREATE")) throw new Error("nope"); } }), false);
});
