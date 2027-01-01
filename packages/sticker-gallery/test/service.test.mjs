// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { createNodeHostRuntime, attachNodeFileBackend } from "@roost/host-node";
import { STICKER_GALLERY_SERVICE, stickerGalleryModule } from "../src/index.ts";
import {
  createHarness,
  derivedScopeId,
  expectRejects,
  galleryDbExists,
  imageContent,
  makeAttachment,
  makeMessage,
  makePng,
} from "./helpers.mjs";

test("service get returns verified bytes, supports metadata-only reads and rejects invalid/missing/closed requests", async () => {
  const bytes = makePng(100, 100);
  const h = await createHarness({ resolver: () => imageContent({ bytes }) });
  try {
    await h.emitAndWait(makeMessage({ id: "m-get-1" }));
    const entry = (await h.service.list()).entries[0];
    const result = await h.service.get(entry.ref);
    assert.deepEqual(result.bytes, bytes);
    assert.equal(result.contentType, "image/png");
    assert.equal(result.entry.id, entry.id);
    const metaOnly = await h.service.get(entry.ref, { withBytes: false });
    assert.equal(metaOnly.bytes, undefined);
    assert.equal(metaOnly.entry.ref, entry.ref);
    await expectRejects(h.service.get("not-a-ref"), /invalid file reference/);
    await expectRejects(h.service.get(`fil_${"0".repeat(32)}`), /sticker not found/);
    await expectRejects(h.service.get(entry.ref, { maxBytes: 0 }), /maxBytes must be an integer/);
    await expectRejects(h.service.get(entry.ref, { withBytes: "yes" }), /withBytes must be a boolean/);
  } finally {
    await h.cleanup();
  }
  await expectRejects(h.service.list(), /gallery is closed/);
});

test("service list paginates newest-first and filters by since, source and reserved category/tag fields", async () => {
  let counter = 0;
  const h = await createHarness({
    resolver: () => {
      counter += 1;
      return imageContent({ bytes: makePng(50 + counter, 50 + counter) });
    },
  });
  try {
    await h.emitAndWait(makeMessage({ id: "m-list-1", channel: { id: "scope-a", type: "group" } }));
    h.clock.now += 1000;
    await h.emitAndWait(makeMessage({ id: "m-list-2", channel: { id: "scope-a", type: "group" } }));
    h.clock.now += 1000;
    await h.emitAndWait(makeMessage({ id: "m-list-3", channel: { id: "scope-b", type: "private" } }));
    const all = await h.service.list();
    assert.equal(all.total, 3);
    assert.equal(all.limit, 50);
    assert.equal(all.offset, 0);
    assert.deepEqual(all.entries.map((entry) => entry.source.messageId), ["m-list-3", "m-list-2", "m-list-1"]);
    const page = await h.service.list({ limit: 2, offset: 0 });
    assert.equal(page.total, 3);
    assert.deepEqual(page.entries.map((entry) => entry.source.messageId), ["m-list-3", "m-list-2"]);
    const lastPage = await h.service.list({ limit: 2, offset: 2 });
    assert.deepEqual(lastPage.entries.map((entry) => entry.source.messageId), ["m-list-1"]);
    const since = await h.service.list({ since: all.entries[1].collectedAt });
    assert.deepEqual(since.entries.map((entry) => entry.source.messageId), ["m-list-3", "m-list-2"]);
    const byScope = await h.service.list({ source: { scopeId: "scope-a" } });
    assert.equal(byScope.total, 2);
    const byPlatform = await h.service.list({ source: { platform: "local", botId: "local-bot" } });
    assert.equal(byPlatform.total, 3);
    assert.equal((await h.service.list({ category: "happy" })).total, 0);
    assert.equal((await h.service.list({ tag: "cat" })).total, 0);

    const badOptions = [
      { limit: 0 },
      { limit: 201 },
      { limit: 1.5 },
      { limit: "1" },
      { offset: -1 },
      { since: -1 },
      { source: "local" },
      { source: { platform: 5 } },
      { category: "" },
      { tag: 7 },
      "nope",
    ];
    for (const options of badOptions) {
      await expectRejects(h.service.list(options), /sticker-gallery: /);
    }
  } finally {
    await h.cleanup();
  }
});

test("remove releases usage and the blob is reclaimed by files.store sweep after TTL", async () => {
  const bytes = makePng(100, 100);
  const h = await createHarness({
    storeConfig: { orphanMinAgeMs: 0, kinds: { sticker: { ttlMs: 1000 } } },
    resolver: () => imageContent({ bytes }),
  });
  try {
    await h.emitAndWait(makeMessage({ id: "m-remove-1" }));
    const entry = (await h.service.list()).entries[0];
    assert.equal((await h.store.stat(entry.ref)).usageCount, 1);
    assert.deepEqual(await h.service.remove(entry.ref), { removed: true });
    assert.equal((await h.service.list()).total, 0);
    assert.equal((await h.store.stat(entry.ref)).usageCount, 0);
    assert.deepEqual(await h.service.remove(entry.ref), { removed: false });
    await expectRejects(h.service.remove("bad"), /invalid file reference/);

    h.clock.now += 2000;
    const swept = await h.store.sweep({ kind: "sticker" });
    assert.ok(swept.removedAssets >= 1);
    assert.equal(swept.freedBytes, bytes.byteLength);
    const storeStats = await h.store.stats();
    assert.equal(storeStats.perKind.sticker?.count ?? 0, 0);
    assert.equal(storeStats.files, 0);
    assert.equal(storeStats.assets, 0);
    await assert.rejects(h.store.getBytes(entry.ref), /filestore:/);
  } finally {
    await h.cleanup();
  }
});

test("clear requires an explicit filter and removes entries with usage release by scope or all", async () => {
  let counter = 0;
  const h = await createHarness({
    resolver: () => {
      counter += 1;
      return imageContent({ bytes: makePng(40 + counter, 40 + counter) });
    },
  });
  try {
    await h.emitAndWait(makeMessage({ id: "m-clear-1", channel: { id: "scope-a", type: "group" } }));
    await h.emitAndWait(makeMessage({ id: "m-clear-2", channel: { id: "scope-a", type: "group" } }));
    await h.emitAndWait(makeMessage({ id: "m-clear-3", channel: { id: "scope-b", type: "private" } }));
    const entries = (await h.service.list()).entries;
    const scopeA = entries.filter((entry) => entry.source.scopeId === derivedScopeId(h.host, "scope-a"));
    const scopeB = entries.filter((entry) => entry.source.scopeId === derivedScopeId(h.host, "scope-b"));
    assert.equal(scopeA.length, 2);
    assert.equal(scopeB.length, 1);

    await expectRejects(h.service.clear(), /clear requires all: true or a source filter/);
    await expectRejects(h.service.clear({ source: {} }), /clear requires all: true or a source filter/);
    await expectRejects(h.service.clear("all"), /clear options must be an object/);
    await expectRejects(h.service.clear({ all: "yes" }), /all must be a boolean/);

    const scoped = await h.service.clear({ scopeId: "scope-a" });
    assert.equal(scoped.removed, 2);
    const remaining = await h.service.list();
    assert.equal(remaining.total, 1);
    assert.equal(remaining.entries[0].source.scopeId, derivedScopeId(h.host, "scope-b"));
    for (const entry of scopeA) {
      assert.equal((await h.store.stat(entry.ref)).usageCount, 0);
    }
    assert.equal((await h.store.stat(scopeB[0].ref)).usageCount, 1);

    const all = await h.service.clear({ all: true });
    assert.equal(all.removed, 1);
    const stats = await h.service.stats();
    assert.equal(stats.entries, 0);
    assert.equal(stats.bytes, 0);
    assert.equal((await h.store.stat(scopeB[0].ref)).usageCount, 0);
    assert.deepEqual(await h.service.clear({ all: true }), { removed: 0 });
  } finally {
    await h.cleanup();
  }
});

test("dispose removes the listener, aborts pending resolution quickly and mode off stays inert", async () => {
  const h = await createHarness({
    galleryConfig: { resolveTimeoutMs: 10_000 },
    resolver: () => new Promise(() => {}),
  });
  try {
    const message = makeMessage({ id: "m-dispose-1" });
    h.ctx.emit("message.received", message);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.resolverState.calls, 1);
    const started = Date.now();
    await h.ctx.dispose();
    assert.ok(Date.now() - started < 500, "dispose must abort pending resolution instead of waiting for the timeout");
    h.ctx.emit("message.received", message);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.resolverState.calls, 1, "listener must be removed on dispose");
    await expectRejects(h.service.list(), /gallery is closed/);
  } finally {
    await h.cleanup();
  }

  const off = await createHarness({ galleryConfig: { mode: "off" } });
  try {
    assert.equal(off.service, undefined);
    off.ctx.emit("message.received", makeMessage({ id: "m-off-1" }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(off.resolverState.calls, 0);
    assert.equal(galleryDbExists(off.dir), false);
  } finally {
    await off.cleanup();
  }
});

test("module rejects duplicate service registration and reports corrupt index files readably", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roost-sticker-dup-"));
  const runtime = createNodeHostRuntime({ dataDir: dir });
  const ctx = createContext();
  try {
    ctx.provide(CONTRACTS.host, attachNodeFileBackend(runtime.host));
    const remove = ctx.provide(STICKER_GALLERY_SERVICE, { placeholder: true });
    assert.throws(() => ctx.plugin(stickerGalleryModule, {}), /stickers\.gallery@1 service is already registered/);
    remove();
    assert.equal(ctx.has(STICKER_GALLERY_SERVICE), false);

    mkdirSync(join(dir, "sticker-gallery"), { recursive: true });
    writeFileSync(join(dir, "sticker-gallery", "gallery.sqlite"), "this is not a sqlite database");
    assert.throws(() => ctx.plugin(stickerGalleryModule, {}), /sticker-gallery: gallery index .* is corrupt or unreadable/);
  } finally {
    await ctx.dispose().catch(() => {});
    runtime.closeAll();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});
