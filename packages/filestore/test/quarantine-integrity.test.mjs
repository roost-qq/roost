// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createNodeHostRuntime, attachNodeFileBackend } from "@roost/host-node";
import { createFileStore } from "@roost/filestore";
import {
  C, FIX, blobFilePath, collectStream, expectCode, makeTempDir, ndjsonBytes,
  reopenStore, sha256Hex, streamOf, withHarness, withRawDb, wrapBackend,
} from "./helpers.mjs";

const taggedPdf = (n) => {
  const b = new Uint8Array(FIX.pdf.byteLength + 1);
  b.set(FIX.pdf, 0);
  b[b.byteLength - 1] = n;
  return b;
};

const blocklistRowCount = (dir, sha) => withRawDb({ dir }, (db) =>
  db.get("SELECT COUNT(*) AS n FROM filestore_blocklist WHERE sha256 = ?", [sha]).n);

test("⑤ explicit quarantine blocks get/retain, keeps stat, hides from list, strips all control chars and is idempotent", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const events = [];
    await store.onFileEvent((e) => { if (e.type === "quarantined") events.push(e); });
    const a = await store.put({ kind: "document", bytes: FIX.pdf });
    const b = await store.put({ kind: "image", bytes: FIX.pdf });
    const c = await store.put({ kind: "image", bytes: FIX.png });
    await store.quarantine({ ref: a.ref, reason: "  bad\n\ttext\x00\r\nmore  " });
    assert.equal(events.length, 2);
    const info = withRawDb({ dir }, (db) => ({
      reason: db.get("SELECT reason FROM filestore_blocklist WHERE sha256 = ?", [sha256Hex(FIX.pdf)]).reason,
      assetReasons: db.all("SELECT quarantine_reason AS r FROM filestore_asset WHERE sha256 = ?", [sha256Hex(FIX.pdf)]).map((x) => x.r),
    }));
    assert.equal(info.reason, "bad  text   more");
    assert.ok(info.assetReasons.every((r) => r === "bad  text   more"));
    assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(info.reason), false);
    await expectCode({ promise: store.get(a.ref), code: C.QUARANTINED });
    await expectCode({ promise: store.getBytes(b.ref), code: C.QUARANTINED });
    await expectCode({ promise: store.retain({ ref: b.ref, refKind: "message", refId: "x" }), code: C.QUARANTINED });
    assert.equal((await store.stat(a.ref)).quarantined, true);
    assert.equal((await store.stat(b.ref)).quarantined, true);
    assert.deepEqual(await store.list(), [c.ref]);
    await store.quarantine({ ref: b.ref, reason: "second attempt ignored" });
    assert.equal(events.length, 2);
    assert.equal(withRawDb({ dir }, (db) => db.get("SELECT reason FROM filestore_blocklist").reason), "bad  text   more");
  });
});

test("⑤ quarantine reason length and control-only validation; long reason truncated only in event summary", async () => {
  await withHarness({}, async ({ store }) => {
    const { ref } = await store.put({ kind: "document", bytes: FIX.pdf });
    for (const bad of ["", "   ", "\x00\n\t", "a".repeat(513), 123, undefined, null]) {
      await expectCode({ promise: store.quarantine({ ref, reason: bad }), code: C.INVALID_INPUT });
    }
    let seenEvent;
    await store.onFileEvent((e) => { if (e.type === "quarantined") seenEvent = e; });
    const longReason = `prefix-${"x".repeat(300)}-suffix`;
    await store.quarantine({ ref, reason: longReason });
    assert.equal(seenEvent.reason.length, 120);
    assert.equal(seenEvent.reason.startsWith("prefix-"), true);
    await expectCode({ promise: store.quarantine({ ref: "fil_123", reason: "ok" }), code: C.INVALID_INPUT });
  });
});

test("⑤ release still works on quarantined assets and subsequent sweep removes unpinned quarantined rows", async () => {
  await withHarness({}, async ({ store }) => {
    const { ref } = await store.put({ kind: "document", bytes: FIX.pdf });
    await store.retain({ ref, refKind: "message", refId: "m1" });
    await store.quarantine({ ref, reason: "policy" });
    assert.equal((await store.sweep()).removedAssets, 0, "usage pin still blocks sweep of quarantined asset");
    await store.release({ ref, refKind: "message", refId: "m1" });
    assert.equal((await store.stat(ref)).usageCount, 0);
    assert.equal((await store.sweep()).removedAssets, 1);
  });
});

test("⑤ blocklist anti-replay survives sweep and reopen and rejects bytes/stream/import before writing blob", async () => {
  const dir = makeTempDir("roost-fs-antireplay");
  const r1 = reopenStore({ dir });
  const sha = sha256Hex(FIX.pdf);
  try {
    const { ref } = await r1.store.put({ kind: "document", bytes: FIX.pdf });
    await r1.store.quarantine({ ref, reason: "malware" });
    assert.equal((await r1.store.sweep()).removedAssets, 1);
    assert.equal(existsSync(blobFilePath(dir, sha)), false);
    assert.equal(blocklistRowCount(dir, sha), 1, "blocklist row survives GC of file/asset rows");
  } finally {
    await r1.close();
  }
  const r2 = reopenStore({ dir });
  try {
    await expectCode({ promise: r2.store.put({ kind: "image", bytes: FIX.pdf }), code: C.QUARANTINED });
    await expectCode({ promise: r2.store.put({ kind: "image", stream: streamOf(FIX.pdf, 3) }), code: C.QUARANTINED });
    assert.equal(existsSync(blobFilePath(dir, sha)), false, "rejected replay never commits blob to CAS path");
    const archive = ndjsonBytes([
      { type: "header", format: "roost.filestore-export", version: 1, createdAt: 1 },
      { type: "entry", kind: "document", contentType: "application/pdf", sha256: sha, size: FIX.pdf.byteLength, usages: [] },
      { type: "bytes", b64: Buffer.from(FIX.pdf).toString("base64") },
      { type: "end" },
    ]);
    const imp = r2.store.import(streamOf(archive, 17));
    await assert.rejects(imp, (err) => {
      assert.equal(err.code, C.QUARANTINED);
      assert.ok(err.message.endsWith("assets imported before failure: 0"));
      return true;
    });
    assert.equal((await r2.store.stats()).assets, 0);
  } finally {
    await r2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑤ replay while existing shared blob stays pinned never duplicates asset nor deletes referenced blob", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const a = await store.put({ kind: "image", bytes: FIX.png });
    const b = await store.put({ kind: "sticker", bytes: FIX.png });
    await store.retain({ ref: b.ref, refKind: "message", refId: "pin-b" });
    const sha = sha256Hex(FIX.png);
    await store.quarantine({ ref: a.ref, reason: "bad" });
    assert.deepEqual(await store.sweep(), { removedFiles: 0, removedAssets: 1, freedBytes: 0 });
    await expectCode({ promise: store.put({ kind: "image", bytes: FIX.png }), code: C.QUARANTINED });
    assert.equal(existsSync(blobFilePath(dir, sha)), true);
    assert.equal((await store.stats()).assets, 1);
    const sb = await store.stat(b.ref);
    assert.equal(sb.usageCount, 1);
    assert.equal(sb.quarantined, true);
  });
});

test("② bit-flip corruption detected at stream EOF: emits quarantined before failing stream with 004 and persists blocklist", async () => {
  const dir = makeTempDir("roost-fs-bitflip");
  const r1 = reopenStore({ dir });
  const sha = sha256Hex(FIX.pdf);
  try {
    const a = await r1.store.put({ kind: "document", bytes: FIX.pdf });
    const b = await r1.store.put({ kind: "image", bytes: FIX.pdf });
    const p = blobFilePath(dir, sha);
    const raw = readFileSync(p);
    raw[10 + 6] ^= 0x40;
    writeFileSync(p, raw);
    const order = [];
    await r1.store.onFileEvent((e) => { if (e.type === "quarantined") order.push(`event:${e.ref === a.ref || e.ref === b.ref}`); });
    const { stream } = await r1.store.get(a.ref);
    const reader = stream.getReader();
    let err;
    try {
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch (e) { err = e; order.push("error"); } finally { reader.releaseLock(); }
    assert.equal(err?.code, C.INTEGRITY_ERROR);
    assert.deepEqual(order, ["event:true", "event:true", "error"]);
    await expectCode({ promise: r1.store.get(b.ref), code: C.QUARANTINED });
    await expectCode({ promise: r1.store.put({ kind: "document", bytes: FIX.pdf }), code: C.QUARANTINED });
    assert.equal(blocklistRowCount(dir, sha), 1);
    const forensic = await r1.store.verify({ ref: a.ref });
    assert.equal(forensic.ok, false);
    assert.equal(forensic.expectedSha256, sha);
    assert.match(forensic.actualSha256, /^[0-9a-f]{64}$/);
    assert.notEqual(forensic.actualSha256, sha);
  } finally {
    await r1.close();
  }
  const r2 = reopenStore({ dir });
  try {
    await expectCode({ promise: r2.store.put({ kind: "document", bytes: FIX.pdf }), code: C.QUARANTINED });
  } finally {
    await r2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("② partial read cancelled early is not treated as verified EOF nor corrupt on healthy blobs", async () => {
  await withHarness({}, async ({ store }) => {
    const big = new Uint8Array(50_000).fill(7);
    const { ref } = await store.put({ kind: "document", bytes: big, contentType: "application/octet-stream" });
    const { stream } = await store.get(ref);
    const reader = stream.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    await reader.cancel();
    reader.releaseLock();
    assert.equal((await store.stat(ref)).quarantined, false);
    assert.equal((await store.getBytes(ref)).bytes.byteLength, big.byteLength);
  });
});

test("② overflow (appended bytes) and payload truncation fail with 004 and quarantine persistently", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const b1 = taggedPdf(11);
    const b2 = taggedPdf(12);
    const r1 = await store.put({ kind: "document", bytes: b1 });
    const r2 = await store.put({ kind: "document", bytes: b2 });
    const p1 = blobFilePath(dir, sha256Hex(b1));
    const raw1 = readFileSync(p1);
    writeFileSync(p1, Buffer.concat([Buffer.from(raw1), Buffer.from("EXTRA")]));
    await expectCode({ promise: store.get(r1.ref), code: C.INTEGRITY_ERROR });
    assert.equal((await store.stat(r1.ref)).quarantined, true);
    await expectCode({ promise: store.put({ kind: "document", bytes: b1 }), code: C.QUARANTINED });
    const p2 = blobFilePath(dir, sha256Hex(b2));
    const raw2 = readFileSync(p2);
    writeFileSync(p2, raw2.subarray(0, raw2.byteLength - 3));
    await expectCode({ promise: store.get(r2.ref), code: C.INTEGRITY_ERROR });
    assert.equal((await store.stat(r2.ref)).quarantined, true);
    await expectCode({ promise: store.put({ kind: "document", bytes: b2 }), code: C.QUARANTINED });
  });
});

test("② corrupt blob header matrix (magic, version, codec=zstd, non-zero flags) fails 004 and quarantines/blacklists", async () => {
  const mutations = [
    (h) => { h[0] = 0x58; },
    (h) => { h[4] = 2; },
    (h) => { h[5] = 1; },
    (h) => { h[9] = 1; },
    (h) => { h[6] = 0x01; },
  ];
  await withHarness({}, async ({ dir, store }) => {
    for (let i = 0; i < mutations.length; i += 1) {
      const payload = taggedPdf(40 + i);
      const sha = sha256Hex(payload);
      const { ref } = await store.put({ kind: "document", bytes: payload });
      const p = blobFilePath(dir, sha);
      const raw = readFileSync(p);
      mutations[i](raw);
      writeFileSync(p, raw);
      await expectCode({ promise: store.get(ref), code: C.INTEGRITY_ERROR });
      assert.equal((await store.stat(ref)).quarantined, true, `header case ${i} quarantined`);
      assert.equal(blocklistRowCount(dir, sha), 1);
      await expectCode({ promise: store.put({ kind: "document", bytes: payload }), code: C.QUARANTINED });
    }
    const extra = taggedPdf(99);
    const { ref } = await store.put({ kind: "document", bytes: extra });
    const raw = readFileSync(blobFilePath(dir, sha256Hex(extra)));
    raw[5] = 1;
    writeFileSync(blobFilePath(dir, sha256Hex(extra)), raw);
    await expectCode({ promise: store.verify({ ref }), code: C.INTEGRITY_ERROR });
    assert.equal((await store.stat(ref)).quarantined, true);
  });
});

test("② streaming wrapper catches hash mismatch at EOF and overflow before yielding excess bytes and stalls on empty loops", async (t) => {
  await t.test("hash mismatch from custom backend fails at EOF after streaming", async () => {
    await withHarness({}, async ({ host, store }) => {
      const payload = taggedPdf(70);
      const { ref } = await store.put({ kind: "document", bytes: payload });
      const real = host.createFileBackend();
      const fakeBytes = new Uint8Array(payload.byteLength).fill(0x42);
      const lying = wrapBackend(real, { name: "lying", get: async () => ({ stream: streamOf(fakeBytes, 3), size: payload.byteLength }) });
      const s2 = createFileStore({ host, backend: lying, orphanMinAgeMs: 0 });
      try {
        const { stream } = await s2.get(ref);
        await assert.rejects(collectStream(stream), (e) => e.code === C.INTEGRITY_ERROR);
        assert.equal((await s2.stat(ref)).quarantined, true);
        await expectCode({ promise: store.put({ kind: "document", bytes: payload }), code: C.QUARANTINED });
      } finally {
        await s2.dispose();
      }
    });
  });
  await t.test("overflowing custom backend stream never yields bytes beyond expectedSize", async () => {
    await withHarness({}, async ({ host, store }) => {
      const { ref } = await store.put({ kind: "document", bytes: FIX.pdf });
      const real = host.createFileBackend();
      const s2 = createFileStore({
        host, orphanMinAgeMs: 0,
        backend: wrapBackend(real, { name: "overflowing", get: async () => ({ stream: streamOf(Buffer.concat([Buffer.from(FIX.pdf), Buffer.from("OVERFLOW")]), 4), size: FIX.pdf.byteLength }) }),
      });
      try {
        const { stream } = await s2.get(ref);
        const reader = stream.getReader();
        let seen = 0;
        let code;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            seen += value.byteLength;
          }
        } catch (e) { code = e.code; } finally { reader.releaseLock(); }
        assert.equal(code, C.INTEGRITY_ERROR);
        assert.ok(seen <= FIX.pdf.byteLength, `yielded ${seen} bytes never exceed declared ${FIX.pdf.byteLength}`);
        assert.ok(seen >= FIX.pdf.byteLength - 4, "only the overflowing chunk itself is withheld");
        assert.equal((await s2.stat(ref)).quarantined, true);
      } finally {
        await s2.dispose();
      }
    });
  });
  await t.test("endless empty-chunk backend stream is stopped by stall guard with 004", { timeout: 10_000 }, async () => {
    await withHarness({}, async ({ host, store }) => {
      const { ref } = await store.put({ kind: "document", bytes: FIX.pdf });
      const real = host.createFileBackend();
      let pulled = 0;
      const endlessEmpty = new ReadableStream({ pull(c) { pulled += 1; c.enqueue(new Uint8Array(0)); } });
      const s2 = createFileStore({
        host, orphanMinAgeMs: 0,
        backend: wrapBackend(real, { name: "stalling", get: async () => ({ stream: endlessEmpty, size: FIX.pdf.byteLength }) }),
      });
      try {
        const { stream } = await s2.get(ref);
        await assert.rejects(collectStream(stream), (e) => e.code === C.INTEGRITY_ERROR);
        assert.ok(pulled <= 32, `stall guard stopped stream after ${pulled} pulls`);
        assert.equal((await s2.stat(ref)).quarantined, true);
      } finally {
        await s2.dispose();
      }
    });
  });
});

test("⑤ in-memory blockedSha256 blocks replay immediately when blocklist DB write fails; explicit quarantine fails 001 redacted", async () => {
  const dir = makeTempDir("roost-fs-dbfail");
  const rt = createNodeHostRuntime({ dataDir: dir });
  const host = attachNodeFileBackend({ ...rt.host, sql: {
    open(file) {
      const raw = rt.host.sql.open(file);
      return {
        get closed() { return raw.closed; },
        exec: (s) => raw.exec(s),
        get: (s, p) => raw.get(s, p),
        all: (s, p) => raw.all(s, p),
        run(s, p) {
          if (s.includes("INSERT INTO filestore_blocklist")) throw new Error("disk I/O error at C:\\secret-dir\\files.sqlite");
          return raw.run(s, p);
        },
        close: () => raw.close(),
      };
    },
  } });
  const store = createFileStore({ host, orphanMinAgeMs: 0 });
  try {
    const a = await store.put({ kind: "document", bytes: FIX.pdf });
    const b = await store.put({ kind: "image", bytes: FIX.pdf });
    const p = blobFilePath(dir, sha256Hex(FIX.pdf));
    const raw = readFileSync(p);
    raw[12] ^= 0x22;
    writeFileSync(p, raw);
    const { stream } = await store.get(a.ref);
    await assert.rejects(collectStream(stream), (e) => e.code === C.INTEGRITY_ERROR);
    const dbState = withRawDb({ dir }, (db) => ({
      q: db.get("SELECT quarantined AS q FROM filestore_asset LIMIT 1").q,
      b: db.get("SELECT COUNT(*) AS n FROM filestore_blocklist").n,
    }));
    assert.deepEqual(dbState, { q: 0, b: 0 }, "blocklist insert failure rolled back DB transaction");
    await expectCode({ promise: store.get(b.ref), code: C.QUARANTINED });
    await expectCode({ promise: store.retain({ ref: b.ref, refKind: "message", refId: "m" }), code: C.QUARANTINED });
    await expectCode({ promise: store.put({ kind: "document", bytes: FIX.pdf }), code: C.QUARANTINED });
    await assert.rejects(store.quarantine({ ref: b.ref, reason: "manual" }), (err) => {
      assert.equal(err.code, C.IO_ERROR);
      assert.equal(err.message.includes("secret-dir"), false);
      assert.equal(err.message.includes("disk I/O error"), false);
      assert.equal(err.cause, undefined);
      return true;
    });
  } finally {
    await store.dispose();
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("③ caller abort of get stream (009) and pre-aborted get (009) never quarantine a healthy asset", async () => {
  await withHarness({}, async ({ store }) => {
    const { ref } = await store.put({ kind: "document", bytes: FIX.pdf });
    const pre = new AbortController();
    pre.abort();
    await expectCode({ promise: store.get(ref, { signal: pre.signal }), code: C.ABORTED });
    const ac = new AbortController();
    const { stream } = await store.get(ref, { signal: ac.signal });
    const reader = stream.getReader();
    const pending = reader.read().then(() => new Error("unexpected chunk"), (e) => e);
    ac.abort();
    const outcome = await pending;
    reader.releaseLock();
    assert.ok(outcome instanceof Error);
    assert.equal(outcome.code, C.ABORTED);
    assert.equal((await store.stat(ref)).quarantined, false);
    assert.deepEqual((await store.getBytes(ref)).bytes, FIX.pdf);
  });
});

test("getBytes respects custom maxBytes limits without quarantining healthy assets", async () => {
  await withHarness({}, async ({ store }) => {
    const { ref } = await store.put({ kind: "document", bytes: FIX.pdf });
    await expectCode({ promise: store.getBytes(ref, { maxBytes: 4 }), code: C.QUOTA_EXCEEDED });
    for (const maxBytes of [0, -1, 1.5, "10"]) {
      await expectCode({ promise: store.getBytes(ref, { maxBytes }), code: C.INVALID_INPUT });
    }
    const ok = await store.getBytes(ref, { maxBytes: FIX.pdf.byteLength });
    assert.equal(ok.bytes.byteLength, FIX.pdf.byteLength);
    assert.equal((await store.stat(ref)).quarantined, false);
  });
});

test("⑤ quarantine on nonexistent ref returns 003 and unquarantine method is absent", async () => {
  await withHarness({}, async ({ store }) => {
    assert.equal("unquarantine" in store, false);
    await expectCode({ promise: store.quarantine({ ref: `fil_${"a".repeat(32)}`, reason: "x" }), code: C.NOT_FOUND });
    assert.equal(typeof store.unquarantine, "undefined");
  });
});
