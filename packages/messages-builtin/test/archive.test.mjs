// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateManifest } from "@roost/sdk";
import { resolveScopeId } from "@roost/sdk";
import {
  MESSAGE_RECEIVED_EVENT,
  MESSAGE_DELIVERED_EVENT,
  MESSAGES_SERVICE,
  MESSAGES_SCHEMA_VERSION,
  createSafeLog,
  extractReadableText,
  inboundToAppendInput,
  outboundToAppendInput,
  sanitizeLogText,
} from "../src/index.ts";
import {
  FILEREF,
  FILEREF2,
  inboundMessage,
  openRaw,
  outboundEvent,
  startMessages,
  waitFor,
  withTempDir,
} from "./helpers.mjs";

function scopeOf(message) {
  const kind = message.channel.type === "private" ? "dm" : message.channel.type === "group" ? "group" : "channel";
  return resolveScopeId({
    platform: message.platform,
    botAccount: message.botId,
    container: { kind, id: message.channel.id },
    ...(kind === "dm" ? { peerId: message.sender.id } : {}),
    senderId: message.sender.id,
  });
}

test("manifest validates and module registers messages@1 with archive tables and FTS", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(validateManifest(manifest), { ok: true, errors: [] });
  assert.equal(manifest.name, "messages-builtin");
  assert.equal(manifest.kind, "feature");
  assert.deepEqual(manifest.provides, ["messages@1"]);
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.equal(manifest.license, "MPL-2.0");
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      assert.ok(service);
      assert.equal(ctx.has(MESSAGES_SERVICE), true);
      const raw = openRaw(dir);
      try {
        const tables = raw
          .all("SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name ASC")
          .map((row) => row.name);
        assert.ok(tables.includes("messages"));
        assert.ok(tables.includes("message_attachments"));
        assert.ok(tables.includes("messages_fts"));
        const record = raw.get("SELECT version FROM roost_schema_migrations WHERE module = ?", ["messages-builtin"]);
        assert.equal(record.version, MESSAGES_SCHEMA_VERSION);
        const stats = await service.stats();
        assert.equal(stats.count, 0);
        assert.equal(stats.scopes, 0);
        assert.equal(stats.firstAt, null);
        assert.equal(stats.lastAt, null);
        assert.ok(stats.searchMode === "fts5" || stats.searchMode === "like");
      } finally {
        raw.close();
      }
    } finally {
      await ctx.dispose();
    }
  });
});

test("inbound message.received archives readable text, face display, reply target and sender role", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      const message = inboundMessage({
        id: "in-1",
        channel: { id: "group-1", type: "group" },
        sender: { id: "u-1", role: "admin" },
        segments: [
          { type: "reply", messageId: "orig-9" },
          { type: "text", text: "hello " },
          { type: "face", kind: "system", name: "微笑", display: "【表情: 微笑】" },
          { type: "text", text: " <faceType=1 ext=AAAA> [face:14] world" },
          { type: "mention", userId: "bot" },
          { type: "markdown", text: " **bold**" },
        ],
      });
      ctx.emit(MESSAGE_RECEIVED_EVENT, message);
      const scope = scopeOf(message);
      const entries = await waitFor(async () => {
        const list = await service.list({ scopeId: scope });
        return list.length > 0 ? list : undefined;
      }, "inbound archive");
      assert.equal(entries.length, 1);
      const entry = entries[0];
      assert.equal(entry.direction, "in");
      assert.equal(entry.externalId, "in-1");
      assert.equal(entry.platform, "local");
      assert.equal(entry.botId, "local-bot");
      assert.equal(entry.scopeId, scope);
      assert.equal(entry.channelType, "group");
      assert.equal(entry.senderId, "u-1");
      assert.equal(entry.senderRole, "admin");
      assert.equal(entry.replyTo, "orig-9");
      assert.equal(entry.createdAt, message.timestamp);
      assert.ok(entry.content.startsWith("hello 【表情: 微笑】"));
      assert.ok(entry.content.includes("world"));
      assert.ok(entry.content.includes("**bold**"));
      assert.equal(entry.content.includes("<faceType"), false);
      assert.equal(entry.content.includes("[face:14]"), false);
      assert.deepEqual(entry.meta, { event: "message.received" });
      assert.deepEqual(entry.attachments, []);
      assert.equal(Number.isInteger(entry.seq), true);
      assert.ok(entry.archivedAt >= message.timestamp);
    } finally {
      await ctx.dispose();
    }
  });
});

test("inbound attachments keep FileRef and metadata but never signed URLs or raw blobs", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      const message = inboundMessage({
        id: "in-attach",
        segments: [{ type: "text", text: "[图片: cat.png] [文件: doc.pdf]" }],
        attachments: [
          {
            kind: "image",
            contentType: "image/png",
            filename: "cat.png",
            size: 2048,
            width: 640,
            height: 480,
            url: "https://multimedia.nt.qq.com.cn/signed?token=SECRET",
            fileRef: FILEREF,
            meta: { raw: "should-not-copy" },
          },
          {
            kind: "file",
            contentType: "application/pdf",
            filename: "doc.pdf",
            size: 900,
            ref: FILEREF2,
            url: "https://multimedia.nt.qq.com.cn/signed2?token=SECRET2",
          },
          { kind: "voice", contentType: "voice", filename: "", size: 12, url: "data:audio/ogg;base64,AAAA" },
        ],
      });
      ctx.emit(MESSAGE_RECEIVED_EVENT, message);
      const scope = scopeOf(message);
      const entry = await waitFor(async () => (await service.list({ scopeId: scope }))[0], "attachment archive");
      assert.equal(entry.content, "[图片: cat.png] [文件: doc.pdf]");
      assert.equal(entry.attachments.length, 3);
      assert.deepEqual(entry.attachments[0], {
        kind: "image",
        fileRef: FILEREF,
        filename: "cat.png",
        contentType: "image/png",
        size: 2048,
        width: 640,
        height: 480,
      });
      assert.equal(entry.attachments[1].fileRef, FILEREF2);
      assert.equal(entry.attachments[2].fileRef, undefined);
      const serialized = JSON.stringify(entry);
      assert.ok(!serialized.includes("multimedia.nt.qq.com.cn"));
      assert.ok(!serialized.includes("token="));
      assert.ok(!serialized.includes("data:audio"));
      assert.ok(!serialized.includes("should-not-copy"));
      const raw = openRaw(dir);
      try {
        const row = raw.get("SELECT content, meta FROM messages WHERE external_id = ?", ["in-attach"]);
        assert.ok(!row.content.includes("SECRET"));
        const attachment = raw.get("SELECT file_ref, meta FROM message_attachments WHERE message_id = ?", [entry.id]);
        assert.equal(attachment.file_ref, FILEREF);
        assert.equal(attachment.meta, null);
      } finally {
        raw.close();
      }
    } finally {
      await ctx.dispose();
    }
  });
});

test("pure-attachment message without text segments archives readable placeholders", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      const message = inboundMessage({
        id: "in-pure-image",
        segments: [],
        attachments: [{ kind: "image", contentType: "image/png", filename: "a.png", size: 10 }],
      });
      ctx.emit(MESSAGE_RECEIVED_EVENT, message);
      const entry = await waitFor(async () => (await service.list({ scopeId: scopeOf(message) }))[0], "pure image archive");
      assert.equal(entry.content, "[图片]");
      assert.equal(entry.attachments.length, 1);
      assert.equal(entry.attachments[0].filename, "a.png");
    } finally {
      await ctx.dispose();
    }
  });
});

test("dedupe blocks repeated inbound/outbound events but allows empty external ids", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      const message = inboundMessage({ id: "dup-1", channel: { id: "c-dup", type: "private" } });
      ctx.emit(MESSAGE_RECEIVED_EVENT, message);
      ctx.emit(MESSAGE_RECEIVED_EVENT, { ...message });
      ctx.emit(MESSAGE_RECEIVED_EVENT, { ...message, channel: { id: "g-other", type: "group" } });
      const scope = scopeOf(message);
      await waitFor(async () => (await service.list({ scopeId: scope })).length === 1, "dedupe settle");
      await service.append({ ...inboundToAppendInput(message), scopeId: scope });
      const sameScope = await service.list({ scopeId: scope });
      assert.equal(sameScope.length, 1);
      assert.equal(sameScope[0].externalId, "dup-1");
      const all = await service.list({ allScopes: true });
      assert.equal(all.length, 2);

      const emptyA = await service.append({ ...inboundToAppendInput(message), id: undefined, externalId: undefined, content: "no-id-a" });
      const emptyB = await service.append({ ...inboundToAppendInput(message), id: undefined, externalId: undefined, content: "no-id-b" });
      assert.equal(emptyA.deduped, false);
      assert.equal(emptyB.deduped, false);
      assert.notEqual(emptyA.entry.id, emptyB.entry.id);

      const outPayload = outboundEvent({ scopeId: scope, externalId: "out-dup" });
      ctx.emit(MESSAGE_DELIVERED_EVENT, outPayload);
      ctx.emit(MESSAGE_DELIVERED_EVENT, outPayload);
      await waitFor(async () => {
        const list = await service.list({ scopeId: scope, direction: "out" });
        return list.length === 1 ? list : undefined;
      }, "outbound dedupe");
      const outbound = await service.list({ scopeId: scope, direction: "out" });
      assert.equal(outbound.length, 1);
      assert.equal(outbound[0].content, "reply from bot");
    } finally {
      await ctx.dispose();
    }
  });
});

test("outbound message.delivered archives direction out with bot sender, attachments and reply target", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    try {
      ctx.emit(
        MESSAGE_DELIVERED_EVENT,
        outboundEvent({
          scopeId: "scope-out",
          externalId: "sent-1",
          content: "final answer",
          replyTo: "in-1",
          attachments: [{ kind: "file", contentType: "text/plain", filename: "a.txt", size: 5, fileRef: FILEREF }],
          url: "https://should-not-store.example/x",
        }),
      );
      const entry = await waitFor(async () => (await service.list({ scopeId: "scope-out" }))[0], "outbound archive");
      assert.equal(entry.direction, "out");
      assert.equal(entry.externalId, "sent-1");
      assert.equal(entry.senderId, "local-bot");
      assert.equal(entry.senderRole, "owner");
      assert.equal(entry.content, "final answer");
      assert.equal(entry.replyTo, "in-1");
      assert.equal(entry.attachments[0].fileRef, FILEREF);
      assert.deepEqual(entry.meta, { event: "message.delivered" });
      assert.ok(!JSON.stringify(entry).includes("should-not-store"));
    } finally {
      await ctx.dispose();
    }
  });
});

test("malformed events are ignored without throwing and archive failures stay non-blocking", async () => {
  await withTempDir(async (dir) => {
    const logs = [];
    const { ctx, service } = startMessages(dir, { logger: (line) => logs.push(line) });
    try {
      const malformed = [
        undefined,
        null,
        42,
        "text",
        {},
        { platform: "local", botId: "bot", channel: { id: "c", type: "private" }, sender: {}, segments: [] },
        { platform: "local", botId: "bot", channel: { id: "c", type: "private" }, sender: { id: "u" }, segments: "not-array" },
      ];
      for (const raw of malformed) assert.doesNotThrow(() => ctx.emit(MESSAGE_RECEIVED_EVENT, raw));
      for (const raw of [undefined, null, {}, { platform: "local", botId: "b", scopeId: "s", senderId: "b", content: 42 }]) {
        assert.doesNotThrow(() => ctx.emit(MESSAGE_DELIVERED_EVENT, raw));
      }
      await waitFor(() => logs.some((line) => line.includes("archive-ignored")), "ignored logs");
      assert.equal((await service.stats()).count, 0);

      const secretContent = "SECRET-BODY https://signed.example/p?token=abc data:image/png;base64,AAAA";
      const before = logs.length;
      ctx.emit(MESSAGE_RECEIVED_EVENT, inboundMessage({ id: "m-bad-shape", segments: [{ type: "text", text: secretContent }], channel: undefined }));
      await waitFor(() => logs.length > before, "malformed log");
      const added = logs.slice(before).join("\n");
      assert.ok(!added.includes("SECRET-BODY"));
      assert.ok(!added.includes("signed.example"));
      assert.ok(!added.includes("base64"));

      // Closing the service while listeners stay attached exercises the failure path.
      await service.dispose();
      const beforeFailure = logs.length;
      ctx.emit(MESSAGE_RECEIVED_EVENT, inboundMessage({ id: "after-close", segments: [{ type: "text", text: secretContent }] }));
      await waitFor(() => logs.slice(beforeFailure).some((line) => line.includes("archive-failed")), "archive failure log");
      const failureLog = logs.slice(beforeFailure).join("\n");
      assert.ok(failureLog.includes("service is closed"));
      assert.ok(!failureLog.includes("SECRET-BODY"));
      assert.ok(!failureLog.includes("signed.example"));
      assert.ok(!failureLog.includes("base64"));
    } finally {
      await ctx.dispose();
    }
  });
});

test("mapping helpers reject malformed payloads and extract readable segment text", () => {
  assert.equal(extractReadableText(null), "");
  assert.equal(extractReadableText([{ type: "unknown", text: "x" }, { type: "image", url: "https://x" }]), "");
  assert.equal(extractReadableText([{ type: "face" }]).length > 0, true);
  assert.equal(inboundToAppendInput(null), undefined);
  assert.equal(inboundToAppendInput({ platform: "local" }), undefined);
  assert.equal(outboundToAppendInput({ platform: "local", botId: "b", scopeId: "s", senderId: "b", content: "x", extra: 1 }).direction, "out");
  assert.equal(outboundToAppendInput({ platform: "local", botId: "b", scopeId: "s", senderId: "b" }), undefined);
  const mapped = inboundToAppendInput(
    inboundMessage({
      id: "",
      attachments: [{ kind: "image", fileRef: "not-a-ref", url: "https://x" }, { kind: "file", fileRef: FILEREF }],
    }),
  );
  assert.equal(mapped.externalId, undefined);
  assert.equal(mapped.attachments.length, 2);
  assert.equal(mapped.attachments[0].fileRef, undefined);
  assert.equal(mapped.attachments[1].fileRef, FILEREF);
});

test("log helpers redact secrets, URLs, data URIs and long base64 tokens", () => {
  const lines = [];
  const log = createSafeLog((line) => lines.push(line), ["super-secret"]);
  log("archive-failed", {
    reason: "x super-secret",
    content: "never-allowed-key",
    error: "https://a.example/x?t=1 data:text/plain;base64,QUJD Bearer abc.def " + "A".repeat(90),
  });
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes("[url]"));
  assert.ok(lines[0].includes("[data]"));
  assert.ok(lines[0].includes("[redacted]"));
  assert.ok(!lines[0].includes("super-secret"));
  assert.ok(!lines[0].includes("never-allowed-key"));
  const sanitized = sanitizeLogText("sk-1234567890abcdef http://x.test/y " + "B".repeat(80));
  assert.ok(!sanitized.includes("sk-1234567890abcdef"));
  assert.ok(!sanitized.includes("http://x.test"));
  assert.ok(!sanitized.includes("B".repeat(80)));
});
