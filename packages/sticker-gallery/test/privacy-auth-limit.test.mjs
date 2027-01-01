// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { attachNodeFileBackend, createNodeHostRuntime } from "@roost/host-node";
import { stickerGalleryModule } from "../src/index.ts";
import { createStickerCollector } from "../src/collector.ts";
import { resolveStickerGalleryConfig } from "../src/config.ts";
import {
  createHarness,
  derivedScopeId,
  derivedSenderId,
  imageContent,
  makeAttachment,
  makeMessage,
  makePng,
} from "./helpers.mjs";

const GALLERY_DB = join("sticker-gallery", "gallery.sqlite");
const LEGACY_SCHEMA = `
CREATE TABLE sticker_gallery_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE sticker_gallery_entries (
  id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL,
  width INTEGER NOT NULL, height INTEGER NOT NULL, platform TEXT NOT NULL,
  bot_id TEXT NOT NULL, scope_id TEXT NOT NULL, sender_id TEXT, message_id TEXT,
  collected_at INTEGER NOT NULL, tags_json TEXT, category TEXT, annotations_json TEXT
);`;

function legacyRow(overrides = {}) {
  return {
    id: "stg_legacy000000000000000000000001",
    ref: `fil_${"a".repeat(32)}`,
    sha256: "b".repeat(64),
    filename: "legacy.png",
    contentType: "image/png",
    size: 5120,
    width: 100,
    height: 100,
    platform: "local",
    botId: "local-bot",
    scopeId: "legacy-openid-raw",
    senderId: "legacy-sender-raw",
    messageId: "legacy-message",
    collectedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createLegacyDb(dir, { version, rows = [], schema = LEGACY_SCHEMA } = {}) {
  const file = join(dir, GALLERY_DB);
  mkdirSync(join(dir, "sticker-gallery"), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(schema);
    if (version !== undefined) {
      db.prepare("INSERT INTO sticker_gallery_meta (key, value) VALUES ('schema_version', ?)").run(version);
    }
    for (const row of rows) {
      db.prepare(
        "INSERT INTO sticker_gallery_entries (id, ref, sha256, filename, content_type, size, width, height, platform, bot_id, scope_id, sender_id, message_id, collected_at, tags_json, category, annotations_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)",
      ).run(
        row.id, row.ref, row.sha256, row.filename, row.contentType, row.size, row.width,
        row.height, row.platform, row.botId, row.scopeId, row.senderId, row.messageId, row.collectedAt,
      );
    }
  } finally {
    db.close();
  }
  return file;
}

function queryDb(dir, sql, params = []) {
  const db = new DatabaseSync(join(dir, GALLERY_DB));
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function filesContaining(dir, needle) {
  const hits = [];
  const visit = (current) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) {
        visit(full);
        continue;
      }
      if (readFileSync(full).includes(needle)) hits.push(full);
    }
  };
  visit(dir);
  return hits;
}

async function expectOpenFailure(dir, pattern) {
  const runtime = createNodeHostRuntime({ dataDir: dir });
  const ctx = createContext();
  try {
    ctx.provide(CONTRACTS.host, attachNodeFileBackend(runtime.host));
    assert.throws(() => ctx.plugin(stickerGalleryModule, {}), pattern);
  } finally {
    await ctx.dispose().catch(() => {});
    runtime.closeAll();
  }
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "roost-sticker-privacy-"));
}

test("privacy: default collection stores domain-separated tokens and no raw private openid anywhere", async () => {
  const logs = [];
  const openid = "openid-private-ABC123-secret";
  const bytes = makePng(100, 100);
  const h = await createHarness({ logger: (line) => logs.push(line), resolver: () => imageContent({ bytes }) });
  try {
    await h.emitAndWait(makeMessage({
      id: "m-private-1",
      channel: { id: openid, type: "private" },
      sender: { id: openid },
    }));
    const entry = (await h.service.list()).entries[0];
    const expectedScope = derivedScopeId(h.host, openid);
    const expectedSender = derivedSenderId(h.host, "local", "local-bot", openid);
    assert.equal(entry.source.scopeId, expectedScope);
    assert.equal(entry.source.senderId, expectedSender);
    assert.notEqual(entry.source.scopeId, entry.source.senderId);
    assert.match(entry.source.scopeId, /^s_[0-9a-f]{16}$/);
    assert.match(entry.source.senderId, /^h_[0-9a-f]{16}$/);
    const stat = await h.store.stat(entry.ref);
    assert.equal(stat.meta.scopeId, expectedScope);
    assert.equal(stat.meta.source, "sticker-gallery");
    for (const surface of [JSON.stringify(entry), JSON.stringify(stat.meta), logs.join("\n")]) {
      assert.ok(!surface.includes(openid), "raw openid leaked");
    }
    assert.deepEqual(filesContaining(h.dir, openid), []);
  } finally {
    await h.cleanup();
  }
});

test("privacy: remove/clear release usage without leaving raw identifiers in asset meta or database files", async () => {
  const openid = "openid-clear-target-999";
  const bytes = makePng(110, 110);
  const h = await createHarness({
    resolver: () => imageContent({ bytes }),
    storeConfig: { orphanMinAgeMs: 0, kinds: { sticker: { ttlMs: 1000 } } },
  });
  try {
    await h.emitAndWait(makeMessage({
      id: "m-clear-privacy-1",
      channel: { id: openid, type: "private" },
      sender: { id: openid },
    }));
    const entry = (await h.service.list()).entries[0];
    assert.equal((await h.service.clear({ all: true })).removed, 1);
    assert.equal((await h.service.list()).total, 0);
    assert.equal((await h.store.stat(entry.ref)).usageCount, 0);
    assert.equal((await h.store.stat(entry.ref)).meta.scopeId, derivedScopeId(h.host, openid));
    assert.deepEqual(filesContaining(h.dir, openid), []);
    h.clock.now += 2000;
    await h.store.sweep({ kind: "sticker" });
    assert.deepEqual(filesContaining(h.dir, openid), []);
    assert.equal(queryDb(h.dir, "SELECT COUNT(*) AS count FROM sticker_gallery_entries")[0].count, 0);
  } finally {
    await h.cleanup();
  }
});

test("privacy: source filters accept original scopeId and derived tokens while sender filter derives hashes", async () => {
  let counter = 0;
  const h = await createHarness({
    resolver: () => {
      counter += 1;
      return imageContent({ bytes: makePng(50 + counter, 50 + counter) });
    },
  });
  try {
    await h.emitAndWait(makeMessage({ id: "m-f-1", channel: { id: "scope-a", type: "group" }, sender: { id: "user-1" } }));
    await h.emitAndWait(makeMessage({ id: "m-f-2", channel: { id: "scope-a", type: "group" }, sender: { id: "user-2" } }));
    await h.emitAndWait(makeMessage({ id: "m-f-3", channel: { id: "scope-b", type: "private" }, sender: { id: "user-1" } }));
    const scopeA = derivedScopeId(h.host, "scope-a");
    const scopeB = derivedScopeId(h.host, "scope-b");
    assert.equal((await h.service.list({ source: { scopeId: "scope-a" } })).total, 2);
    assert.equal((await h.service.list({ source: { scopeId: scopeA } })).total, 2);
    const bySender = await h.service.list({ source: { platform: "local", botId: "local-bot", senderId: "user-1" } });
    assert.equal(bySender.total, 2);
    const senderToken = bySender.entries[0].source.senderId;
    assert.equal((await h.service.list({ source: { platform: "local", botId: "local-bot", senderId: senderToken } })).total, 2);
    await assert.rejects(
      h.service.list({ source: { senderId: "secret-raw-id" } }),
      (error) => {
        assert.match(error.message, /senderId filter requires platform and botId/);
        assert.ok(!error.message.includes("secret-raw-id"));
        return true;
      },
    );
    assert.equal((await h.service.clear({ scopeId: "scope-a" })).removed, 2);
    const remaining = await h.service.list();
    assert.equal(remaining.total, 1);
    assert.equal(remaining.entries[0].source.scopeId, scopeB);
    assert.equal((await h.service.clear({ scopeId: scopeB })).removed, 1);
  } finally {
    await h.cleanup();
  }
});

test("privacy: hashSenderId=false keeps raw sender opt-out while scope stays derived", async () => {
  const h = await createHarness({
    galleryConfig: { privacy: { hashSenderId: false } },
    resolver: () => imageContent({ bytes: makePng(90, 90) }),
  });
  try {
    await h.emitAndWait(makeMessage({
      id: "m-optout-1",
      channel: { id: "scope-optout", type: "private" },
      sender: { id: "raw-user-optout" },
    }));
    const entry = (await h.service.list()).entries[0];
    assert.equal(entry.source.senderId, "raw-user-optout");
    assert.equal(entry.source.scopeId, derivedScopeId(h.host, "scope-optout"));
    assert.equal((await h.service.list({ source: { senderId: "raw-user-optout" } })).total, 1);
  } finally {
    await h.cleanup();
  }
});

test("auth: owner-only accepts exact qualified/raw owners and rejects ordinary different ids", async () => {
  let counter = 0;
  const h = await createHarness({
    galleryConfig: { sources: { collectWho: "owner", owners: ["local:user-1", "user-2"] } },
    resolver: () => {
      counter += 1;
      return imageContent({ bytes: makePng(95 + counter, 95 + counter) });
    },
  });
  try {
    await h.emitAndWait(makeMessage({ id: "m-auth-0", sender: { id: "user-99" } }));
    assert.equal(h.resolverState.calls, 0);
    await h.emitAndWait(makeMessage({ id: "m-auth-1", sender: { id: "user-1" } }));
    await h.emitAndWait(makeMessage({ id: "m-auth-2", sender: { id: "user-2" } }));
    assert.equal(h.resolverState.calls, 2);
    assert.equal((await h.service.list()).total, 2);
  } finally {
    await h.cleanup();
  }
});

test("auth: owner-only rejects 128-char prefix collisions and overlong ids without truncation", async () => {
  const ownerId = "a".repeat(128);
  const h = await createHarness({
    galleryConfig: { sources: { collectWho: "owner", owners: [`local:${ownerId}`] } },
    resolver: () => imageContent({ bytes: makePng(96, 96) }),
  });
  try {
    await h.emitAndWait(makeMessage({ id: "m-prefix-1", sender: { id: `${ownerId}x` } }));
    await h.emitAndWait(makeMessage({ id: "m-prefix-2", sender: { id: `${"a".repeat(127)}b` } }));
    await h.emitAndWait(makeMessage({ id: "m-prefix-3", sender: { id: `${ownerId}${ownerId}` } }));
    assert.equal(h.resolverState.calls, 0);
    assert.equal((await h.service.list()).total, 0);
    await h.emitAndWait(makeMessage({ id: "m-prefix-ok", sender: { id: ownerId } }));
    assert.equal(h.resolverState.calls, 1);
  } finally {
    await h.cleanup();
  }
});

test("auth: owner-only rejects invisible, control, bidi and whitespace identities", async () => {
  const ownerId = "owner-visible";
  const h = await createHarness({
    galleryConfig: { sources: { collectWho: "owner", owners: [`local:${ownerId}`] } },
    resolver: () => imageContent({ bytes: makePng(97, 97) }),
  });
  try {
    const attacks = [
      `${ownerId}\u200b`,
      `\u200b${ownerId}`,
      "owner\u200b-visible",
      `\u202e${ownerId}`,
      `${ownerId}\u0000`,
      `${ownerId}\n`,
      ` ${ownerId}`,
      `${ownerId} `,
      "owner visible",
    ];
    let index = 0;
    for (const attack of attacks) {
      index += 1;
      await h.emitAndWait(makeMessage({ id: `m-invis-${index}`, sender: { id: attack } }));
    }
    await h.emitAndWait(makeMessage({
      id: "m-invis-channel",
      channel: { id: `${ownerId}\u200b`, type: "group" },
      sender: { id: ownerId },
    }));
    assert.equal(h.resolverState.calls, 0);
    await h.emitAndWait(makeMessage({ id: "m-invis-ok", sender: { id: ownerId } }));
    assert.equal(h.resolverState.calls, 1);
  } finally {
    await h.cleanup();
  }
});

test("auth: owner-only rejects colon, empty-segment, case and malformed platform variants", async () => {
  const h = await createHarness({
    galleryConfig: { sources: { collectWho: "owner", owners: ["local:user-1", "local:", ":user-1"] } },
    resolver: () => imageContent({ bytes: makePng(98, 98) }),
  });
  try {
    const attacks = [
      { id: "m-colon-1", sender: { id: "local:user-1" } },
      { id: "m-colon-2", sender: { id: "user-1:extra" } },
      { id: "m-colon-3", sender: { id: ":user-1" } },
      { id: "m-colon-4", sender: { id: "local:" } },
      { id: "m-colon-5", sender: { id: "User-1" } },
      { id: "m-colon-6", sender: { id: "" } },
      { id: "m-colon-7", platform: "local:extra", sender: { id: "user-1" } },
    ];
    for (const message of attacks) await h.emitAndWait(makeMessage(message));
    assert.equal(h.resolverState.calls, 0);
    await h.emitAndWait(makeMessage({ id: "m-colon-ok", sender: { id: "user-1" } }));
    assert.equal(h.resolverState.calls, 1);
  } finally {
    await h.cleanup();
  }
});

test("auth: collectWho=all still drops malformed identities before resolving", async () => {
  const h = await createHarness({ resolver: () => imageContent({ bytes: makePng(99, 99) }) });
  try {
    await h.emitAndWait(makeMessage({ id: "m-all-bad-1", sender: { id: "bad\u200bsender" } }));
    await h.emitAndWait(makeMessage({ id: "m-all-bad-2", sender: { id: "x".repeat(129) } }));
    await h.emitAndWait(makeMessage({ id: "m-all-bad-3", channel: { id: "bad\u202e", type: "group" } }));
    assert.equal(h.resolverState.calls, 0);
    await h.emitAndWait(makeMessage({ id: "m-all-ok", sender: { id: "valid-user" } }));
    assert.equal(h.resolverState.calls, 1);
  } finally {
    await h.cleanup();
  }
});

test("rate limit: hourly window recovers from persisted index across module restart", async () => {
  const dir = makeTempDir();
  const config = { limits: { maxPerHour: 1 } };
  const first = await createHarness({ dir, galleryConfig: config, resolver: () => imageContent({ bytes: makePng(100, 100) }) });
  try {
    await first.emitAndWait(makeMessage({ id: "m-restart-1" }));
    assert.equal((await first.service.stats()).hourlyCount, 1);
    await first.cleanup({ keepDir: true });
  } catch (error) {
    await first.cleanup();
    throw error;
  }
  const logs = [];
  const second = await createHarness({
    dir,
    galleryConfig: config,
    logger: (line) => logs.push(line),
    resolver: () => imageContent({ bytes: makePng(101, 101) }),
  });
  try {
    await second.emitAndWait(makeMessage({ id: "m-restart-2" }));
    assert.equal(second.resolverState.calls, 0);
    assert.equal((await second.service.list()).total, 1);
    assert.equal((await second.service.stats()).hourlyCount, 1);
    assert.ok(logs.join("\n").includes("skipped (rate_limited)"));
    second.clock.now += 3_600_001;
    await second.emitAndWait(makeMessage({ id: "m-restart-3" }));
    assert.equal(second.resolverState.calls, 1);
    assert.equal((await second.service.list()).total, 2);
    assert.equal((await second.service.stats()).hourlyCount, 1);
  } finally {
    await second.cleanup();
  }
});

test("rate limit: sliding window boundary and clock rollback follow persisted timestamps", async () => {
  const h = await createHarness({
    galleryConfig: { limits: { maxPerHour: 2 } },
    resolver: () => imageContent({ bytes: makePng(102, 102) }),
  });
  try {
    await h.emitAndWait(makeMessage({ id: "m-window-1" }));
    const collectedAt = h.clock.now;
    h.clock.now = collectedAt + 3_599_999;
    assert.equal((await h.service.stats()).hourlyCount, 1);
    h.clock.now = collectedAt + 3_600_000;
    assert.equal((await h.service.stats()).hourlyCount, 0);
    h.clock.now = collectedAt - 10_000;
    assert.equal((await h.service.stats()).hourlyCount, 1);
  } finally {
    await h.cleanup();
  }
});

test("rate limit: remove/clear reduce persisted count while quota rejections do not", async () => {
  let counter = 0;
  const resolver = () => {
    counter += 1;
    return imageContent({ bytes: makePng(60 + counter, 60 + counter) });
  };
  const h = await createHarness({
    galleryConfig: { limits: { maxPerHour: 2, maxEntries: 2 } },
    resolver,
  });
  try {
    await h.emitAndWait(makeMessage({ id: "m-rc-1" }));
    await h.emitAndWait(makeMessage({ id: "m-rc-2" }));
    assert.equal((await h.service.stats()).hourlyCount, 2);
    const first = (await h.service.list()).entries[1];
    await h.service.remove(first.ref);
    assert.equal((await h.service.stats()).hourlyCount, 1);
    await h.emitAndWait(makeMessage({ id: "m-rc-3" }));
    assert.equal((await h.service.stats()).hourlyCount, 2);
    await h.service.clear({ all: true });
    assert.equal((await h.service.stats()).hourlyCount, 0);
    await h.emitAndWait(makeMessage({ id: "m-rc-4" }));
    assert.equal((await h.service.stats()).hourlyCount, 1);
  } finally {
    await h.cleanup();
  }
  const quota = await createHarness({
    galleryConfig: { limits: { maxPerHour: 5, maxEntries: 1 } },
    resolver,
  });
  try {
    await quota.emitAndWait(makeMessage({ id: "m-quota-1" }));
    await quota.emitAndWait(makeMessage({ id: "m-quota-2" }));
    const stats = await quota.service.stats();
    assert.equal(stats.entries, 1);
    assert.equal(stats.hourlyCount, 1);
    assert.equal(stats.sessionSkipped, 1);
  } finally {
    await quota.cleanup();
  }
});

test("rate limit: index query failure fails closed for collection and stats stays readable", async () => {
  const h = await createHarness({ withStore: false });
  try {
    const logs = [];
    const index = {
      countCollectedSince() { throw new Error("db down secret-detail"); },
    };
    const collector = createStickerCollector({
      ctx: h.ctx,
      host: h.host,
      config: resolveStickerGalleryConfig({ limits: { maxPerHour: 5 }, logger: (line) => logs.push(line) }),
      index,
      runExclusive: (task) => task(),
    });
    collector.handleMessage(makeMessage({ id: "m-failclosed-1" }));
    await collector.whenIdle();
    assert.equal(h.resolverState.calls, 0);
    assert.equal(collector.sessionSkipped(), 1);
    assert.ok(logs.join("\n").includes("skipped (rate_limited)"));
    assert.ok(!logs.join("\n").includes("secret-detail"));
    assert.throws(() => collector.hourlyCount(), /sticker-gallery: failed to read gallery index/);
    await collector.dispose();
  } finally {
    await h.cleanup();
  }
});

test("schema: v1 index migrates raw scope and sender tokens transactionally and idempotently", async () => {
  const dir = makeTempDir();
  const oldHash = `h_${"c".repeat(16)}`;
  createLegacyDb(dir, {
    version: "1",
    rows: [
      legacyRow({ scopeId: "legacy-openid-raw", senderId: "legacy-sender-raw" }),
      legacyRow({
        id: "stg_legacy000000000000000000000002",
        ref: `fil_${"d".repeat(32)}`,
        sha256: "e".repeat(64),
        scopeId: "legacy-openid-raw",
        senderId: oldHash,
      }),
    ],
  });
  const first = await createHarness({ dir });
  let expectedScope;
  try {
    const list = await first.service.list();
    assert.equal(list.total, 2);
    expectedScope = derivedScopeId(first.host, "legacy-openid-raw");
    const rawSenderEntry = list.entries.find((entry) => entry.id.endsWith("01"));
    const hashedSenderEntry = list.entries.find((entry) => entry.id.endsWith("02"));
    assert.equal(rawSenderEntry.source.scopeId, expectedScope);
    assert.equal(rawSenderEntry.source.senderId, derivedSenderId(first.host, "local", "local-bot", "legacy-sender-raw"));
    assert.equal(hashedSenderEntry.source.scopeId, expectedScope);
    assert.equal(hashedSenderEntry.source.senderId, oldHash);
    assert.deepEqual(queryDb(dir, "SELECT value FROM sticker_gallery_meta WHERE key = 'schema_version'"), [{ value: "2" }]);
    assert.deepEqual(filesContaining(dir, "legacy-openid-raw"), []);
    await first.cleanup({ keepDir: true });
  } catch (error) {
    await first.cleanup();
    throw error;
  }
  const second = await createHarness({ dir });
  try {
    const list = await second.service.list();
    assert.equal(list.total, 2);
    for (const entry of list.entries) assert.equal(entry.source.scopeId, expectedScope);
    const rows = queryDb(dir, "SELECT scope_id FROM sticker_gallery_entries");
    assert.ok(rows.every((row) => row.scope_id === expectedScope));
  } finally {
    await second.cleanup();
  }
});

test("schema: unknown future schema version fails closed without modifying the database", async () => {
  const dir = makeTempDir();
  createLegacyDb(dir, { version: "9", rows: [legacyRow()] });
  try {
    await expectOpenFailure(dir, /sticker-gallery: unsupported gallery index schema version/);
    assert.deepEqual(queryDb(dir, "SELECT value FROM sticker_gallery_meta WHERE key = 'schema_version'"), [{ value: "9" }]);
    assert.equal(queryDb(dir, "SELECT COUNT(*) AS count FROM sticker_gallery_entries")[0].count, 1);
    assert.equal(queryDb(dir, "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_sticker_gallery%'")[0].count, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test("schema: missing schema version with existing entries fails closed readably", async () => {
  const dir = makeTempDir();
  createLegacyDb(dir, { rows: [legacyRow()] });
  try {
    await expectOpenFailure(dir, /sticker-gallery: missing gallery index schema version/);
    assert.equal(queryDb(dir, "SELECT COUNT(*) AS count FROM sticker_gallery_entries")[0].count, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test("schema: failed v1 migration rolls back and keeps the legacy version intact", async () => {
  const dir = makeTempDir();
  const brokenSchema = `
CREATE TABLE sticker_gallery_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE sticker_gallery_entries (
  id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL,
  width INTEGER NOT NULL, height INTEGER NOT NULL, platform TEXT NOT NULL,
  bot_id TEXT NOT NULL, scope_id TEXT NOT NULL, message_id TEXT,
  collected_at INTEGER NOT NULL, tags_json TEXT, category TEXT, annotations_json TEXT
);`;
  const file = join(dir, GALLERY_DB);
  mkdirSync(join(dir, "sticker-gallery"), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(brokenSchema);
    db.prepare("INSERT INTO sticker_gallery_meta (key, value) VALUES ('schema_version', '1')").run();
    db.prepare(
      "INSERT INTO sticker_gallery_entries (id, ref, sha256, filename, content_type, size, width, height, platform, bot_id, scope_id, message_id, collected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("stg_broken", `fil_${"f".repeat(32)}`, "1".repeat(64), "b.png", "image/png", 5120, 100, 100, "local", "local-bot", "raw-scope", "m-1", 1_700_000_000_000);
  } finally {
    db.close();
  }
  try {
    await expectOpenFailure(dir, /sticker-gallery: failed to open gallery index/);
    assert.deepEqual(queryDb(dir, "SELECT value FROM sticker_gallery_meta WHERE key = 'schema_version'"), [{ value: "1" }]);
    assert.deepEqual(queryDb(dir, "SELECT scope_id FROM sticker_gallery_entries"), [{ scope_id: "raw-scope" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});
