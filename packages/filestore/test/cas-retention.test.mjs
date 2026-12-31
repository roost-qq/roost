// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_KIND_POLICIES, KNOWN_KINDS } from "@roost/filestore";
import { BLOB_HEADER_BYTES, isFileRef } from "@roost/sdk";
import { planSweep } from "../src/retention.ts";
import {
  C, FIX, blobFilePath, collectStream, expectCode, makeTempDir, reopenStore,
  sha256Hex, streamOf, tmpFiles, withHarness, withRawDb,
} from "./helpers.mjs";

test("① put stores 2/2-sharded CAS blob with 10-byte ROFS header and logical sha256/size", async () => {
  await withHarness({}, async ({ dir, store, host }) => {
    const bytes = FIX.png;
    const sha = sha256Hex(bytes);
    const res = await store.put({ kind: "image", bytes });
    const p = blobFilePath(dir, sha);
    assert.match(sha, /^[0-9a-f]{64}$/);
    assert.equal(sha, host.sha256(bytes));
    assert.equal(p, join(dir, "filestore", "blobs", sha.slice(0, 2), sha.slice(2, 4), sha));
    assert.equal(existsSync(p), true);
    const raw = readFileSync(p);
    assert.deepEqual(Array.from(raw.subarray(0, 6)), [0x52, 0x4f, 0x46, 0x53, 1, 0]);
    assert.equal(raw.readUInt32BE(6), 0);
    assert.deepEqual(new Uint8Array(raw.subarray(BLOB_HEADER_BYTES)), bytes);
    assert.equal(raw.byteLength, bytes.byteLength + 10);
    const got = await store.getBytes(res.ref);
    assert.deepEqual(got.bytes, bytes);
    assert.equal(got.sha256, sha);
    assert.equal(got.size, bytes.byteLength);
    assert.equal(got.contentType, "image/png");
    const stats = await store.stats();
    assert.deepEqual({ files: stats.files, assets: stats.assets, usages: stats.usages, bytes: stats.bytes }, { files: 1, assets: 1, usages: 0, bytes: bytes.byteLength });
  });
});

test("① dedup shares one file/blob row but creates distinct FileRefs and independent metadata", async () => {
  await withHarness({}, async ({ dir, store, host }) => {
    const a = await store.put({ kind: "image", bytes: FIX.png, filename: "a.png", meta: { tag: "one" } });
    const b = await store.put({ kind: "sticker", bytes: FIX.png, filename: "b.png", meta: { tag: "two", _v: 9 } });
    assert.equal(isFileRef(a.ref), true);
    assert.notEqual(a.ref, b.ref);
    assert.equal(a.deduped, false);
    assert.equal(b.deduped, true);
    const sa = await store.stat(a.ref);
    const sb = await store.stat(b.ref);
    assert.equal(sa.sha256, sb.sha256);
    assert.equal(sa.kind, "image");
    assert.equal(sb.kind, "sticker");
    assert.equal(sa.filename, "a.png");
    assert.equal(sb.filename, "b.png");
    assert.equal(sa.meta.tag, "one");
    assert.equal(sb.meta._v, 9);
    const backend = host.createFileBackend();
    assert.equal((await backend.list()).length, 1);
    assert.deepEqual((await backend.list()).map((k) => existsSync(blobFilePath(dir, k))), [true]);
    const stats = await store.stats();
    assert.equal(stats.files, 1);
    assert.equal(stats.assets, 2);
  });
});

test("① deduped flag becomes false again after sweep removes the last referencing asset and file", async () => {
  await withHarness({ startNow: 1000, storeOptions: { defaultKindPolicy: { ttlMs: 100 } } }, async ({ dir, store, clock }) => {
    const a = await store.put({ kind: "image", bytes: FIX.pdf });
    assert.equal(a.deduped, false);
    clock.advance(101);
    await store.sweep();
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.pdf))), false);
    const b = await store.put({ kind: "image", bytes: FIX.pdf });
    assert.equal(b.deduped, false);
    assert.notEqual(a.ref, b.ref);
  });
});

test("① empty payload roundtrip hashes to canonical SHA-256 of empty bytes", async () => {
  await withHarness({}, async ({ store }) => {
    const res = await store.put({ kind: "temp", stream: streamOf(new Uint8Array(0), 8) });
    const sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const got = await store.getBytes(res.ref);
    assert.equal(got.sha256, sha);
    assert.equal(got.size, 0);
    assert.equal(got.bytes.byteLength, 0);
    assert.equal((await store.stat(res.ref)).contentType, "application/octet-stream");
  });
});

test("① large multi-chunk stream put/get roundtrips byte-identical without tmp leftovers", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const size = 300_123;
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 97) bytes[i] = (i * 31) & 0xff;
    const res = await store.put({ kind: "document", stream: streamOf(bytes, 8191), filename: "large.bin" });
    assert.equal((await store.stat(res.ref)).size, size);
    const viaStream = await collectStream((await store.get(res.ref)).stream);
    assert.equal(viaStream.byteLength, size);
    assert.equal(sha256Hex(viaStream), sha256Hex(bytes));
    assert.deepEqual(await store.getBytes(res.ref).then((r) => r.bytes), bytes);
    assert.deepEqual(tmpFiles(dir), []);
    const allTmp = readdirSync(join(dir, "filestore", "blobs", ".tmp"));
    assert.deepEqual(allTmp, []);
  });
});

test("expectedSha256 mismatch fails 004 before commit and leaves no file/asset row or blob", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const wrong = "0".repeat(64);
    await expectCode({ promise: store.put({ kind: "image", bytes: FIX.png, expectedSha256: wrong }), code: C.INTEGRITY_ERROR });
    const s = await store.stats();
    assert.equal(s.files, 0);
    assert.equal(s.assets, 0);
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.png))), false);
    assert.deepEqual(tmpFiles(dir), []);
    const ok = await store.put({ kind: "image", bytes: FIX.png, expectedSha256: sha256Hex(FIX.png) });
    assert.equal(ok.deduped, false);
  });
});

test("③ maxFileBytes rejects oversize stream and bytes with 006 and cleans tmp and input reader", { timeout: 15_000 }, async () => {
  await withHarness({ storeOptions: { defaultKindPolicy: { maxFileBytes: 32 } } }, async ({ dir, store }) => {
    let cancelled = false;
    const oversizeStream = new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(128).fill(1)); },
      pull() { return new Promise(() => {}); },
      cancel() { cancelled = true; },
    });
    await expectCode({ promise: store.put({ kind: "image", stream: oversizeStream }), code: C.QUOTA_EXCEEDED });
    await expectCode({ promise: store.put({ kind: "image", bytes: new Uint8Array(33) }), code: C.QUOTA_EXCEEDED });
    const exact = await store.put({ kind: "image", bytes: new Uint8Array(32) });
    assert.equal((await store.stat(exact.ref)).size, 32);
    assert.equal((await store.stats()).assets, 1);
    assert.deepEqual(tmpFiles(dir), []);
    assert.equal(cancelled, true);
  });
});

test("③ zero maxBytes/maxEntries/ttlMs disables total and age limits while keeping maxFileBytes", async () => {
  await withHarness({ startNow: 10_000, storeOptions: { defaultKindPolicy: { ttlMs: 0, maxBytes: 0, maxEntries: 0, maxFileBytes: 1000 } } }, async ({ store, clock }) => {
    for (let i = 0; i < 30; i += 1) await store.put({ kind: "image", bytes: new Uint8Array(40).fill(i) });
    clock.advance(1e12);
    const s = await store.sweep();
    assert.deepEqual(s, { removedFiles: 0, removedAssets: 0, freedBytes: 0 });
    assert.equal((await store.stats()).assets, 30);
  });
});

test("③ maxBytes quota rejects over-limit put with 006 without evicting existing assets and isolates kinds", async () => {
  await withHarness({ storeOptions: { kinds: { image: { maxBytes: 100, maxEntries: 0, ttlMs: 0 }, document: { maxBytes: 0, maxEntries: 0, ttlMs: 0 } } } }, async ({ store }) => {
    const a = await store.put({ kind: "image", bytes: new Uint8Array(60) });
    const b = await store.put({ kind: "image", bytes: new Uint8Array(40) });
    await expectCode({ promise: store.put({ kind: "image", bytes: new Uint8Array(1) }), code: C.QUOTA_EXCEEDED });
    await store.retain({ ref: a.ref, refKind: "message", refId: "keep-a" });
    await store.sweep();
    const stats = await store.stats();
    assert.equal(stats.perKind.image.count, 2);
    assert.equal(stats.perKind.image.bytes, 100);
    const doc = await store.put({ kind: "document", bytes: new Uint8Array(500) });
    assert.equal((await store.stat(doc.ref)).size, 500);
    await store.release({ ref: a.ref, refKind: "message", refId: "keep-a" });
    assert.equal((await store.getBytes(b.ref)).size, 40);
  });
});

test("③ maxEntries quota blocks put at boundary and sweep never evicts quota-satisfied pinned/fresh rows", async () => {
  await withHarness({ storeOptions: { kinds: { image: { maxEntries: 2, maxBytes: 0, ttlMs: 0, maxFileBytes: 1000 } } } }, async ({ store }) => {
    const a = await store.put({ kind: "image", bytes: FIX.png });
    await store.put({ kind: "image", bytes: FIX.pdf });
    await expectCode({ promise: store.put({ kind: "image", bytes: FIX.text }), code: C.QUOTA_EXCEEDED });
    assert.deepEqual(await store.sweep(), { removedFiles: 0, removedAssets: 0, freedBytes: 0 });
    await store.quarantine({ ref: a.ref, reason: "free one slot" });
    const sw = await store.sweep();
    assert.equal(sw.removedAssets, 1);
    const c = await store.put({ kind: "image", bytes: FIX.text });
    assert.equal(isFileRef(c.ref), true);
    assert.equal((await store.stats()).perKind.image.count, 2);
  });
});

test("③ kind TTL evicts only unreferenced assets by created_at and last_access_at reads do not extend life", async () => {
  await withHarness({ startNow: 1000, storeOptions: { kinds: { image: { ttlMs: 1000, maxBytes: 0, maxEntries: 0 } } } }, async ({ store, clock }) => {
    const a = await store.put({ kind: "image", bytes: FIX.png });
    const b = await store.put({ kind: "image", bytes: FIX.jpeg });
    await store.retain({ ref: b.ref, refKind: "message", refId: "pin-b" });
    clock.advance(500);
    await store.get(a.ref);
    assert.ok((await store.stat(a.ref)).lastAccessAt > (await store.stat(a.ref)).createdAt);
    clock.advance(499);
    assert.equal((await store.sweep()).removedAssets, 0);
    clock.advance(2);
    const sw = await store.sweep();
    assert.equal(sw.removedAssets, 1);
    assert.deepEqual(await store.list(), [b.ref]);
  });
});

test("③ sweep quota eviction removes oldest unreferenced candidates first and never pinned ones", async () => {
  const dir = makeTempDir("roost-fs-quota");
  const r1 = reopenStore({ dir, startNow: 1000, storeOptions: { kinds: { image: { ttlMs: 0, maxBytes: 0, maxEntries: 0 } } } });
  const refs = {};
  try {
    refs.a = (await r1.store.put({ kind: "image", bytes: new Uint8Array(50).fill(1) })).ref;
    r1.clock.advance(10);
    refs.b = (await r1.store.put({ kind: "image", bytes: new Uint8Array(50).fill(2) })).ref;
    r1.clock.advance(10);
    refs.c = (await r1.store.put({ kind: "image", bytes: new Uint8Array(50).fill(3) })).ref;
    r1.clock.advance(10);
    refs.d = (await r1.store.put({ kind: "image", bytes: new Uint8Array(20).fill(4) })).ref;
    await r1.store.retain({ ref: refs.a, refKind: "message", refId: "m1" });
    await r1.store.retain({ ref: refs.c, refKind: "message", refId: "m3" });
  } finally {
    await r1.close();
  }
  const r = reopenStore({ dir, startNow: 2000, storeOptions: { kinds: { image: { ttlMs: 0, maxBytes: 110, maxEntries: 0 } } } });
  try {
    assert.deepEqual(await r.store.sweep({ dryRun: true }), { removedFiles: 2, removedAssets: 2, freedBytes: 70 });
    const sw = await r.store.sweep();
    assert.deepEqual(sw, { removedFiles: 2, removedAssets: 2, freedBytes: 70 });
    assert.equal((await r.store.stats()).bytes, 100);
    await expectCode({ promise: r.store.stat(refs.b), code: C.NOT_FOUND });
    await expectCode({ promise: r.store.stat(refs.d), code: C.NOT_FOUND });
    assert.equal((await r.store.getBytes(refs.a)).size, 50);
    assert.equal((await r.store.getBytes(refs.c)).size, 50);
  } finally {
    await r.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("③ sweep dryRun has zero side effects and matches real execution counts exactly", async () => {
  await withHarness({ startNow: 1000, storeOptions: { kinds: { image: { ttlMs: 100, maxBytes: 1000, maxEntries: 0 } } } }, async ({ dir, store, clock }) => {
    const a = await store.put({ kind: "image", bytes: FIX.png });
    const b = await store.put({ kind: "image", bytes: FIX.pdf });
    clock.advance(200);
    await store.put({ kind: "image", bytes: FIX.jpeg });
    await store.retain({ ref: a.ref, refKind: "message", refId: "pin" });
    const before = await store.stats();
    const dry = await store.sweep({ dryRun: true });
    const afterDry = await store.stats();
    assert.deepEqual(afterDry, before);
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.pdf))), true);
    const real = await store.sweep();
    assert.deepEqual(real, dry);
    assert.equal(real.removedAssets, 1);
    assert.equal(real.removedFiles, 1);
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.pdf))), false);
    const afterReal = await store.stats();
    assert.equal(before.bytes - afterReal.bytes, real.freedBytes);
    assert.equal(before.files - afterReal.files, real.removedFiles);
    assert.equal(before.assets - afterReal.assets, real.removedAssets);
    await expectCode({ promise: store.stat(b.ref), code: C.NOT_FOUND });
  });
});

test("③ sweep({ kind }) limits eviction to target kind and quarantined unreferenced assets bypass TTL", async () => {
  await withHarness({ startNow: 1000, storeOptions: { defaultKindPolicy: { ttlMs: 10, maxBytes: 0, maxEntries: 0 } } }, async ({ store, clock }) => {
    const img = await store.put({ kind: "image", bytes: FIX.png });
    const doc = await store.put({ kind: "document", bytes: FIX.pdf });
    await store.retain({ ref: doc.ref, refKind: "message", refId: "keep-doc" });
    await store.quarantine({ ref: img.ref, reason: "bad" });
    clock.advance(5);
    const sw = await store.sweep({ kind: "image" });
    assert.equal(sw.removedAssets, 1);
    assert.deepEqual(await store.list(), [doc.ref]);
    assert.deepEqual(await store.sweep({ kind: "document" }), { removedFiles: 0, removedAssets: 0, freedBytes: 0 });
    assert.equal((await store.stat(doc.ref)).quarantined, false);
  });
});

test("④ usage pins survive TTL/quota sweeps; release is idempotent and unpin enables GC", async () => {
  const dir = makeTempDir("roost-fs-pin");
  const r1 = reopenStore({ dir, startNow: 1000, storeOptions: { defaultKindPolicy: { ttlMs: 50, maxBytes: 0, maxEntries: 0 } } });
  let ref;
  try {
    ref = (await r1.store.put({ kind: "image", bytes: FIX.png })).ref;
    await r1.store.retain({ ref, refKind: "message", refId: "m1" });
    await r1.store.retain({ ref, refKind: "message", refId: "m1" });
    assert.equal((await r1.store.stat(ref)).usageCount, 1);
    r1.clock.advance(10_000);
    assert.equal((await r1.store.sweep()).removedAssets, 0);
  } finally {
    await r1.close();
  }
  const r2 = reopenStore({ dir, startNow: 20_000, storeOptions: { defaultKindPolicy: { ttlMs: 50, maxBytes: 4, maxEntries: 1 } } });
  try {
    assert.equal((await r2.store.sweep()).removedAssets, 0, "pinned asset survives quota over-limit too");
    await r2.store.release({ ref, refKind: "message", refId: "m1" });
    await r2.store.release({ ref, refKind: "message", refId: "m1" });
    assert.equal((await r2.store.stat(ref)).usageCount, 0);
    const sw = await r2.store.sweep();
    assert.equal(sw.removedAssets, 1);
    await expectCode({ promise: r2.store.stat(ref), code: C.NOT_FOUND });
  } finally {
    await r2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("④ file row and physical blob survive until the last asset reference is removed (no premature free)", async () => {
  await withHarness({ startNow: 1000, storeOptions: { kinds: { image: { ttlMs: 100, maxBytes: 0, maxEntries: 0 }, sticker: { ttlMs: 1000, maxBytes: 0, maxEntries: 0 } } } }, async ({ dir, store, clock }) => {
    const a = await store.put({ kind: "image", bytes: FIX.pdf });
    const b = await store.put({ kind: "sticker", bytes: FIX.pdf });
    const p = blobFilePath(dir, sha256Hex(FIX.pdf));
    clock.advance(500);
    const sw1 = await store.sweep();
    assert.deepEqual(sw1, { removedFiles: 0, removedAssets: 1, freedBytes: 0 });
    await expectCode({ promise: store.get(a.ref), code: C.NOT_FOUND });
    assert.deepEqual((await store.getBytes(b.ref)).bytes, FIX.pdf);
    assert.equal(existsSync(p), true);
    assert.equal((await store.stats()).files, 1);
    clock.advance(1000);
    const sw2 = await store.sweep();
    assert.deepEqual(sw2, { removedFiles: 1, removedAssets: 1, freedBytes: FIX.pdf.byteLength });
    assert.equal(existsSync(p), false);
    assert.equal((await store.stats()).files, 0);
  });
});

test("④ retain rows are unique per (owner, refKind, refId, asset) and count independently", async () => {
  await withHarness({}, async ({ store }) => {
    const { ref } = await store.put({ kind: "image", bytes: FIX.png });
    await store.retain({ ref, refKind: "message", refId: "m1" });
    await store.retain({ ref, refKind: "message", refId: "m1" });
    assert.equal((await store.stat(ref)).usageCount, 1);
    await store.retain({ ref, refKind: "message", refId: "m2" });
    await store.retain({ ref, refKind: "session", refId: "m1" });
    assert.equal((await store.stat(ref)).usageCount, 3);
    await store.release({ ref, refKind: "message", refId: "m1" });
    assert.equal((await store.stat(ref)).usageCount, 2);
    await store.release({ ref, refKind: "message", refId: "missing" });
    assert.equal((await store.stat(ref)).usageCount, 2);
  });
});

test("stats reports exact files/assets/usages/bytes and perKind aggregates", async () => {
  await withHarness({}, async ({ store }) => {
    const a = await store.put({ kind: "image", bytes: FIX.png });
    await store.put({ kind: "image", bytes: FIX.jpeg });
    const b = await store.put({ kind: "audio", bytes: FIX.mp3Id3 });
    await store.retain({ ref: a.ref, refKind: "message", refId: "1" });
    await store.retain({ ref: b.ref, refKind: "message", refId: "2" });
    const s = await store.stats();
    assert.deepEqual({ ...s.perKind }, {
      image: { count: 2, bytes: FIX.png.byteLength + FIX.jpeg.byteLength },
      audio: { count: 1, bytes: FIX.mp3Id3.byteLength },
    });
    assert.deepEqual([s.files, s.assets, s.usages, s.bytes], [3, 3, 2, FIX.png.byteLength + FIX.jpeg.byteLength + FIX.mp3Id3.byteLength]);
  });
});

test("list filters kind, olderThan (strict <), limit and ordering while excluding quarantined", async () => {
  await withHarness({ startNow: 1000 }, async ({ store, clock }) => {
    const r1 = await store.put({ kind: "image", bytes: FIX.png });
    clock.advance(10);
    const r2 = await store.put({ kind: "image", bytes: FIX.jpeg });
    clock.advance(10);
    const r3 = await store.put({ kind: "document", bytes: FIX.pdf });
    await store.quarantine({ ref: r2.ref, reason: "hidden" });
    assert.deepEqual(await store.list(), [r1.ref, r3.ref]);
    assert.deepEqual(await store.list({ kind: "image" }), [r1.ref]);
    assert.deepEqual(await store.list({ olderThan: 1010 }), [r1.ref]);
    assert.deepEqual(await store.list({ limit: 1 }), [r1.ref]);
    assert.deepEqual(await store.list({ kind: "image", olderThan: 999 }), []);
  });
});

test("verify confirms healthy blobs and flags/quarantines tampered content", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const { ref } = await store.put({ kind: "document", bytes: FIX.pdf });
    const ok = await store.verify({ ref });
    assert.deepEqual(ok, { ok: true, expectedSha256: sha256Hex(FIX.pdf), actualSha256: sha256Hex(FIX.pdf) });
    const p = blobFilePath(dir, sha256Hex(FIX.pdf));
    const raw = readFileSync(p);
    raw[raw.byteLength - 1] ^= 0xff;
    writeFileSync(p, raw);
    const bad = await store.verify({ ref });
    assert.equal(bad.ok, false);
    assert.equal(bad.expectedSha256, sha256Hex(FIX.pdf));
    assert.notEqual(bad.actualSha256, bad.expectedSha256);
    assert.equal((await store.stat(ref)).quarantined, true);
    await expectCode({ promise: store.get(ref), code: C.QUARANTINED });
  });
});

test("missing blob marks asset quarantined on get (003) and verify, but allows re-put repair (sha not blacklisted)", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const { ref } = await store.put({ kind: "document", bytes: FIX.pdf });
    const sha = sha256Hex(FIX.pdf);
    const p = blobFilePath(dir, sha);
    unlinkSync(p);
    await expectCode({ promise: store.get(ref), code: C.NOT_FOUND });
    assert.equal((await store.stat(ref)).quarantined, true);
    const v = await store.verify({ ref });
    assert.deepEqual(v, { ok: false, expectedSha256: sha, actualSha256: "" });
    const repaired = await store.put({ kind: "document", bytes: FIX.pdf });
    assert.notEqual(repaired.ref, ref);
    assert.equal((await store.getBytes(repaired.ref)).size, FIX.pdf.byteLength);
  });
});

test("orphanMinAgeMs grace keeps young unreferenced blobs on disk while aged orphans are reaped by root sweep", async () => {
  await withHarness({ startNow: 1000, storeOptions: { orphanMinAgeMs: 60_000, defaultKindPolicy: { ttlMs: 10, maxBytes: 0, maxEntries: 0 } } }, async ({ dir, store, host, clock }) => {
    await store.put({ kind: "image", bytes: FIX.png });
    clock.advance(100);
    const sw = await store.sweep();
    assert.equal(sw.removedFiles, 1);
    const p = blobFilePath(dir, sha256Hex(FIX.png));
    assert.equal(existsSync(p), true, "young blob is retained inside orphan grace window even after file row removal");
    const backend = host.createFileBackend();
    const freshOrphan = await backend.put(streamOf(new Uint8Array(16).fill(5), 16));
    const oldDate = new Date(Date.now() - 120_000);
    utimesSync(p, oldDate, oldDate);
    await store.sweep();
    assert.equal(existsSync(p), false);
    assert.equal(existsSync(blobFilePath(dir, freshOrphan.key)), true, "fresh direct backend orphan stays inside grace window");
  });
});

test("custom open-kind policies: unknown kind falls back to temp policy and per-kind override; unknownKindPolicy reject preserves existing reads", async () => {
  const dir = makeTempDir("roost-fs-kind");
  const r1 = reopenStore({ dir, startNow: 1000, storeOptions: { kinds: { "custom-kind": { maxFileBytes: 50 }, temp: { maxFileBytes: 99 } }, unknownKindPolicy: "temp" } });
  let keepRef;
  try {
    keepRef = (await r1.store.put({ kind: "custom-kind", bytes: new Uint8Array(50) })).ref;
    assert.equal((await r1.store.stat(keepRef)).kind, "custom-kind");
    await expectCode({ promise: r1.store.put({ kind: "custom-kind", bytes: new Uint8Array(51) }), code: C.QUOTA_EXCEEDED });
    await r1.store.put({ kind: "another-unknown", bytes: new Uint8Array(60) });
    await expectCode({ promise: r1.store.put({ kind: "another-unknown", bytes: new Uint8Array(100) }), code: C.QUOTA_EXCEEDED });
    await r1.store.put({ kind: "image", bytes: FIX.png });
  } finally {
    await r1.close();
  }
  const h2 = reopenStore({ dir, startNow: 1000, storeOptions: { unknownKindPolicy: "reject" } });
  try {
    await expectCode({ promise: h2.store.put({ kind: "custom-kind", bytes: new Uint8Array(10) }), code: C.INVALID_INPUT });
    assert.equal((await h2.store.list()).length, 3);
    assert.equal((await h2.store.getBytes(keepRef)).bytes.length, 50);
    assert.deepEqual(await h2.store.sweep(), { removedFiles: 0, removedAssets: 0, freedBytes: 0 });
  } finally {
    await h2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retention planner pure unit: partial sha reference overlap counts freed files and bytes exactly once", () => {
  const mk = (id, sha, size) => ({ id, kind: "image", sha256: sha, owner: "o", size, createdAt: 1, quarantined: true });
  const c1 = mk("fil_" + "1".repeat(32), "a".repeat(64), 30);
  const c2 = mk("fil_" + "2".repeat(32), "a".repeat(64), 30);
  const c3 = mk("fil_" + "3".repeat(32), "b".repeat(64), 50);
  const shaRefCounts = new Map([["a".repeat(64), 2], ["b".repeat(64), 3]]);
  const plan = planSweep({
    candidates: [c1, c2, c3], kindTotals: { image: { count: 5, bytes: 170 } },
    shaRefCounts, policyFor: () => ({ ttlMs: 0, maxBytes: 0, maxFileBytes: 1000, maxEntries: 0 }), now: 10,
  });
  assert.equal(plan.removedAssets, 3);
  assert.equal(plan.removedFiles, 1);
  assert.equal(plan.freedBytes, 30);
});

test("defaultKindPolicy merges below kinds[kind] and DEFAULT_KIND_POLICIES match ADR table", async () => {
  assert.equal(DEFAULT_KIND_POLICIES.sticker.ttlMs, 0);
  assert.equal(DEFAULT_KIND_POLICIES.temp.ttlMs, 86_400_000);
  assert.deepEqual([...KNOWN_KINDS].sort(), Object.keys(DEFAULT_KIND_POLICIES).sort());
  await withHarness({ storeOptions: { defaultKindPolicy: { maxFileBytes: 100, ttlMs: 555 }, kinds: { image: { maxFileBytes: 200 } } } }, async ({ store }) => {
    const okImg = await store.put({ kind: "image", bytes: new Uint8Array(180) });
    assert.equal((await store.stat(okImg.ref)).size, 180);
    await expectCode({ promise: store.put({ kind: "image", bytes: new Uint8Array(201) }), code: C.QUOTA_EXCEEDED });
    await expectCode({ promise: store.put({ kind: "audio", bytes: new Uint8Array(101) }), code: C.QUOTA_EXCEEDED });
  });
});

test("schema stores three prefixed tables plus blocklist, composite PK and foreign_keys=1", async () => {
  await withHarness({}, async ({ dir, store }) => {
    await store.put({ kind: "image", bytes: FIX.png });
    const info = withRawDb({ dir }, (db) => ({
      fk: db.get("PRAGMA foreign_keys").foreign_keys,
      journal: db.get("PRAGMA journal_mode").journal_mode,
      tables: db.all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map((r) => r.name),
      mig: db.get("SELECT module, version FROM roost_schema_migrations WHERE module = ?", ["filestore"]),
      uv: db.get("PRAGMA user_version").user_version,
      sqlLeak: db.all("SELECT sql FROM sqlite_master WHERE name LIKE 'filestore_%'").every((r) => !String(r.sql).includes("fil_")),
    }));
    assert.equal(info.fk, 1);
    assert.equal(info.journal, "wal");
    assert.deepEqual(info.tables, ["filestore_asset", "filestore_blocklist", "filestore_file", "filestore_usage", "roost_schema_migrations"]);
    assert.deepEqual({ ...info.mig }, { module: "filestore", version: 1 });
    assert.equal(info.uv, 1);
    assert.equal(info.sqlLeak, true);
  });
});
