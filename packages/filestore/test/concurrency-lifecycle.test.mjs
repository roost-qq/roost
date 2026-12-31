// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createContext } from "@roost/kernel";
import {
  attachNodeFileBackend, createNodeFileBackend, createNodeHostRuntime, createNodeSql, hostNodeModule,
} from "@roost/host-node";
import { createFileStore, filesStoreModule } from "@roost/filestore";
import { CONTRACTS, FileStoreError, isFileRef } from "@roost/sdk";
import {
  C, FIX, blobFilePath, collectStream, expectCode, expectSyncCode, makeTempDir,
  reopenStore, sha256Hex, streamOf, tmpFiles, withHarness, withRawDb, wrapBackend,
} from "./helpers.mjs";

const timed = (name, fn) => test(name, { timeout: 20_000 }, fn);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollUntil(check, timeoutMs = 3000) {
  const start = Date.now();
  while (!check()) {
    const expired = Date.now() - start > timeoutMs;
    if (expired) return false;
    await sleep(10);
  }
  return true;
}

async function drainUntilError(stream, maxReads = 200) {
  const reader = stream.getReader();
  try {
    for (let i = 0; i < maxReads; i += 1) {
      const { done } = await reader.read();
      if (done) return null;
    }
    return null;
  } catch (error) {
    return error;
  } finally {
    reader.releaseLock();
  }
}

const readAfterDisposeBounded = async (reader) => {
  const r = await Promise.race([
    reader.read().then((v) => ({ state: "resolved", v }), (e) => ({ state: "rejected", e })),
    sleep(2000).then(() => ({ state: "timeout" })),
  ]);
  return r;
};

timed("⑧ concurrent identical stream puts on one instance dedup to 1 blob/file and 20 distinct FileRefs with 19 deduped=true", async () => {
  await withHarness({}, async ({ dir, store, host }) => {
    const bytes = new Uint8Array(4096);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7) & 0xff;
    const results = await Promise.all(Array.from({ length: 20 }, () => store.put({ kind: "image", stream: streamOf(bytes, 128) })));
    const refs = new Set(results.map((r) => r.ref));
    assert.equal(refs.size, 20);
    assert.equal(results.filter((r) => r.deduped).length, 19);
    assert.equal(results.filter((r) => !r.deduped).length, 1);
    const backend = host.createFileBackend();
    assert.equal((await backend.list()).length, 1);
    assert.deepEqual(tmpFiles(dir), []);
    const s = await store.stats();
    assert.deepEqual([s.files, s.assets, s.bytes], [1, 20, 4096]);
  });
});

timed("⑧ interleaved concurrent put/get/retain/sweep never deadlocks and leaves exact FK/file consistency", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const pinned = await store.put({ kind: "image", bytes: FIX.png });
    await store.retain({ ref: pinned.ref, refKind: "message", refId: "always-pinned" });
    const tasks = [
      ...Array.from({ length: 12 }, (_, i) => () => store.put({ kind: "image", bytes: FIX.png, meta: { i } })),
      ...Array.from({ length: 8 }, (_, i) => () => store.put({ kind: "document", bytes: FIX.pdf, meta: { i } })),
      ...Array.from({ length: 10 }, () => () => store.getBytes(pinned.ref)),
      ...Array.from({ length: 6 }, () => () => store.sweep()),
    ];
    const settled = await Promise.all(tasks.map((fn) => Promise.resolve().then(fn)));
    assert.equal(settled.length, 36);
    assert.equal((await store.stat(pinned.ref)).usageCount, 1);
    const s = await store.stats();
    const sqlCounts = withRawDb({ dir }, (db) => ({
      files: db.get("SELECT COUNT(*) AS c FROM filestore_file").c,
      assets: db.get("SELECT COUNT(*) AS c FROM filestore_asset").c,
      orphanFiles: db.get("SELECT COUNT(*) AS c FROM filestore_file f WHERE NOT EXISTS (SELECT 1 FROM filestore_asset a WHERE a.sha256 = f.sha256)").c,
      danglingAssets: db.get("SELECT COUNT(*) AS c FROM filestore_asset a WHERE NOT EXISTS (SELECT 1 FROM filestore_file f WHERE f.sha256 = a.sha256)").c,
    }));
    assert.deepEqual([sqlCounts.files, sqlCounts.assets], [s.files, s.assets]);
    assert.equal(sqlCounts.orphanFiles, 0, "no zero-reference file rows left after sweep transactions");
    assert.equal(sqlCounts.danglingAssets, 0);
  });
});

timed("⑧ two independent FileStore instances on same dataDir share WAL safely and disposing one leaves the other working", async () => {
  await withHarness({}, async ({ dir, host, store }) => {
    const s2 = createFileStore({ host, orphanMinAgeMs: 0 });
    try {
      const p1 = Array.from({ length: 8 }, (_, i) => store.put({ kind: "image", bytes: FIX.png, meta: { ownerTag: i } }));
      const p2 = Array.from({ length: 8 }, (_, i) => s2.put({ kind: "image", bytes: FIX.png, meta: { ownerTag: i + 100 } }));
      const all = await Promise.all([...p1, ...p2]);
      assert.equal(new Set(all.map((r) => r.ref)).size, 16);
      const st1 = await store.stats();
      const st2 = await s2.stats();
      assert.equal(st1.files, 1);
      assert.equal(st1.assets, 16);
      assert.deepEqual({ ...st2.perKind }, { ...st1.perKind });
      await Promise.all(all.map((r) => s2.retain({ ref: r.ref, refKind: "batch", refId: `k-${r.ref}` })));
      assert.equal((await s2.stats()).usages, 16);
    } finally {
      await s2.dispose();
    }
    assert.equal((await store.getBytes((await store.list())[0])).size, FIX.png.byteLength);
    assert.equal(existsSync(join(dir, "filestore", "files.sqlite")), true);
  });
});

timed("⑧ cross-instance concurrent puts from two separate host runtimes merge cleanly without UNIQUE collisions", async () => {
  const dir = makeTempDir("roost-two-rt");
  const rtA = createNodeHostRuntime({ dataDir: dir });
  const rtB = createNodeHostRuntime({ dataDir: dir });
  const sA = createFileStore({ host: attachNodeFileBackend(rtA.host), orphanMinAgeMs: 0 });
  const sB = createFileStore({ host: attachNodeFileBackend(rtB.host), orphanMinAgeMs: 0 });
  try {
    const jobs = [];
    for (let i = 0; i < 6; i += 1) {
      jobs.push(sA.put({ kind: "temp", bytes: FIX.text }));
      jobs.push(sB.put({ kind: "temp", bytes: FIX.text }));
      jobs.push(sA.put({ kind: "image", bytes: FIX.png }));
      jobs.push(sB.put({ kind: "image", bytes: FIX.png }));
    }
    const out = await Promise.all(jobs);
    assert.equal(out.length, 24);
    assert.equal((await sA.stats()).files, 2);
    assert.equal((await sA.stats()).assets, 24);
    await sA.dispose();
    const stillWorks = await sB.put({ kind: "image", bytes: FIX.pdf });
    assert.equal((await sB.getBytes(stillWorks.ref)).size, FIX.pdf.byteLength);
  } finally {
    await sA.dispose().catch(() => undefined);
    await sB.dispose().catch(() => undefined);
    rtA.closeAll();
    rtB.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

timed("⑧ busy_timeout lock contention fails bounded with redacted 001 and recovers immediately after external ROLLBACK", async () => {
  await withHarness({ storeOptions: { busyTimeoutMs: 80 } }, async ({ dir, store }) => {
    const { ref } = await store.put({ kind: "image", bytes: FIX.png });
    const lrt = createNodeSql({ dataDir: dir });
    const ldb = lrt.sql.open("filestore/files.sqlite");
    try {
      ldb.exec("BEGIN IMMEDIATE");
      const start = Date.now();
      await assert.rejects(store.retain({ ref, refKind: "message", refId: "secret-ref-id-lock-test" }), (err) => {
        assert.ok(err instanceof FileStoreError);
        assert.equal(err.code, C.IO_ERROR);
        assert.equal(err.message.includes("secret-ref-id"), false);
        assert.equal(err.message.includes("filestore_usage"), false);
        return true;
      });
      assert.ok(Date.now() - start < 3000, "busy_timeout bounded wait finished well before test timeout");
      ldb.exec("ROLLBACK");
      await store.retain({ ref, refKind: "message", refId: "secret-ref-id-lock-test" });
      assert.equal((await store.stat(ref)).usageCount, 1);
    } finally {
      try { ldb.exec("ROLLBACK"); } catch { /* already rolled back */ }
      lrt.closeAll();
    }
  });
});

timed("⑨ backend native error mid-stream maps to redacted 001 with zero partial rows and source cancelled", async () => {
  await withHarness({}, async ({ host }) => {
    let cancelled = false;
    const real = host.createFileBackend();
    const failing = wrapBackend(real, {
      name: "enosp",
      put: async (stream) => {
        const r = stream.getReader();
        await r.read();
        await r.cancel().catch(() => undefined);
        r.releaseLock();
        throw new Error("ENOSPC: no space left on device, open '/mnt/secret-volume/blob.tmp'");
      },
    });
    const store = createFileStore({ host, backend: failing, orphanMinAgeMs: 0 });
    try {
      const src = new ReadableStream({
        start(c) { c.enqueue(new Uint8Array(256).fill(3)); },
        pull() { return new Promise(() => {}); },
        cancel() { cancelled = true; },
      });
      await assert.rejects(store.put({ kind: "image", stream: src }), (err) => {
        assert.equal(err.code, C.IO_ERROR);
        assert.equal(err.message.includes("/mnt/secret-volume"), false);
        assert.equal(err.message.includes("ENOSPC"), false);
        assert.equal(err.cause, undefined);
        return true;
      });
      assert.equal(cancelled, true);
      const s = await store.stats();
      assert.deepEqual([s.files, s.assets], [0, 0]);
    } finally {
      await store.dispose();
    }
  });
});

timed("⑨ asset PK collision after blob commit rolls back tx and compensates newly created unreferenced blob", async () => {
  const dir = makeTempDir("roost-pk-collide");
  const rt = createNodeHostRuntime({ dataDir: dir });
  const base = attachNodeFileBackend(rt.host);
  const host = { ...base, uuid: () => "11111111-2222-4333-8444-555555555555" };
  const store = createFileStore({ host, orphanMinAgeMs: 0 });
  try {
    const a = await store.put({ kind: "image", bytes: FIX.png });
    assert.equal(isFileRef(a.ref), true);
    const shaB = sha256Hex(FIX.jpeg);
    await assert.rejects(store.put({ kind: "image", bytes: FIX.jpeg }), (err) => {
      assert.equal(err.code, C.IO_ERROR);
      assert.equal(err.message.includes("filestore_asset"), false);
      assert.equal(err.message.includes("UNIQUE"), false);
      return true;
    });
    assert.equal(existsSync(blobFilePath(dir, shaB)), false, "compensation removed newly committed unreferenced blob of failed asset insert");
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.png))), true);
    const s = await store.stats();
    assert.deepEqual([s.files, s.assets], [1, 1], "transaction rollback removed half-inserted file row too");
  } finally {
    await store.dispose();
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("newFileRef falls back to pure TS Sha256-derived 32 hex when host.uuid is non-standard", async () => {
  await withHarness({}, async ({ runtime }) => {
    const base = attachNodeFileBackend({ ...runtime.host, uuid: () => "non-hex-id" });
    const store = createFileStore({ host: base, orphanMinAgeMs: 0 });
    try {
      const { ref } = await store.put({ kind: "temp", bytes: FIX.text });
      assert.equal(isFileRef(ref), true);
      assert.equal(isFileRef(`fil_${"0".repeat(32)}`), true);
      assert.notEqual(ref, `fil_${"0".repeat(32)}`);
    } finally {
      await store.dispose();
    }
  });
});

timed("③ inner transaction quota re-check catches cross-connection concurrent insert and compensates staged blob (006)", async () => {
  await withHarness({ storeOptions: { kinds: { image: { maxBytes: 100, maxEntries: 0, ttlMs: 0, maxFileBytes: 1000 } } } }, async ({ dir, host, store }) => {
    await store.put({ kind: "image", bytes: new Uint8Array(20).fill(1) });
    const real = host.createFileBackend();
    const payload = new Uint8Array(60).fill(2);
    let injected = false;
    const adversarial = wrapBackend(real, {
      name: "adversarial-quota",
      put: async (stream, options) => {
        const res = await real.put(stream, options);
        if (!injected) {
          injected = true;
          withRawDb({ dir }, (db) => {
            const otherSha = "9".repeat(64);
            db.run("INSERT INTO filestore_file(sha256, size, created_at, last_access_at) VALUES (?, ?, ?, ?)", [otherSha, 50, 100, 100]);
            db.run("INSERT INTO filestore_asset(id, kind, filename, content_type, sha256, owner, created_by, quarantined, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)",
              [`fil_${"8".repeat(32)}`, "image", null, "image/png", otherSha, "rival", "{}", 100]);
          });
        }
        return res;
      },
    });
    const s2 = createFileStore({ host, backend: adversarial, orphanMinAgeMs: 0, kinds: { image: { maxBytes: 100, maxEntries: 0, ttlMs: 0, maxFileBytes: 1000 } } });
    try {
      await expectCode({ promise: s2.put({ kind: "image", stream: streamOf(payload, 7) }), code: C.QUOTA_EXCEEDED });
      assert.equal(injected, true);
      assert.equal(existsSync(blobFilePath(dir, sha256Hex(payload))), false, "blob committed by backend before inner quota rejection was deleted");
      assert.equal((await s2.getBytes((await store.list({ kind: "image" })).find((r) => r !== `fil_${"8".repeat(32)}`))).size, 20);
    } finally {
      await s2.dispose();
    }
  });
});

timed("⑪ dispose is idempotent with identical Promise, rejects all 16 methods and forScope with 010, releases file lock for rename", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const { ref } = await store.put({ kind: "image", bytes: FIX.png });
    const p1 = store.dispose();
    const p2 = store.dispose();
    assert.equal(p1, p2, "repeated dispose returns exact same Promise object");
    await p1;
    const missing = ref;
    await expectCode({ promise: store.put({ kind: "image", bytes: FIX.png }), code: C.STORE_CLOSED });
    await expectCode({ promise: store.get(missing), code: C.STORE_CLOSED });
    await expectCode({ promise: store.getBytes(missing), code: C.STORE_CLOSED });
    await expectCode({ promise: store.stat(missing), code: C.STORE_CLOSED });
    await expectCode({ promise: store.list(), code: C.STORE_CLOSED });
    await expectCode({ promise: store.retain({ ref: missing, refKind: "message", refId: "1" }), code: C.STORE_CLOSED });
    await expectCode({ promise: store.release({ ref: missing, refKind: "message", refId: "1" }), code: C.STORE_CLOSED });
    await expectCode({ promise: store.quarantine({ ref: missing, reason: "x" }), code: C.STORE_CLOSED });
    await expectCode({ promise: store.sweep(), code: C.STORE_CLOSED });
    await expectCode({ promise: store.stats(), code: C.STORE_CLOSED });
    await expectCode({ promise: store.verify({ ref: missing }), code: C.STORE_CLOSED });
    await expectCode({ promise: store.export(), code: C.STORE_CLOSED });
    await expectCode({ promise: store.import(streamOf(FIX.text)), code: C.STORE_CLOSED });
    await expectCode({ promise: store.onFileEvent(() => {}), code: C.STORE_CLOSED });
    expectSyncCode({ run: () => store.forScope({ owner: "late" }), code: C.STORE_CLOSED });
    await store.dispose();

    const dbFile = join(dir, "filestore", "files.sqlite");
    renameSync(dbFile, `${dbFile}.moved`);
    assert.equal(existsSync(`${dbFile}.moved`), true);
  });
});

timed("⑪ dispose with idle unread and partially read get streams closes handles so dataDir is removable on Windows", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const big = new Uint8Array(100_000).fill(11);
    const { ref: r1 } = await store.put({ kind: "document", bytes: big });
    const { ref: r2 } = await store.put({ kind: "image", bytes: FIX.png });
    const idle = (await store.get(r1)).stream;
    const active = (await store.get(r2)).stream;
    const r2reader = active.getReader();
    await r2reader.read();
    await store.dispose();
    await idle.cancel().catch(() => undefined);
    const settled = await readAfterDisposeBounded(r2reader);
    assert.notEqual(settled.state, "timeout");
    r2reader.releaseLock();
    rmSync(dir, { recursive: true, force: true });
    assert.equal(existsSync(dir), false);
  });
});

timed("⑪ dispose during in-flight hanging backend-stage put aborts stream, returns bounded, rejects 010 and cleans .tmp", async (t) => {
  const intervalSpy = t.mock.method(globalThis, "setInterval", () => ({ unref() {}, ref() {}, close() {} }));
  await withHarness({}, async ({ dir, store }) => {
    let cancelled = false;
    const src = new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(128).fill(1)); },
      pull() { return new Promise(() => {}); },
      cancel() { cancelled = true; },
    });
    const putPromise = store.put({ kind: "image", stream: src }).then(() => "resolved", (e) => e);
    assert.equal(await pollUntil(() => tmpFiles(dir).length === 1), true, "staging .tmp file appeared");
    const d = await Promise.race([store.dispose().then(() => "disposed"), sleep(4000).then(() => "timeout")]);
    assert.equal(d, "disposed", "dispose bounded despite source stream hanging");
    const err = await putPromise;
    assert.ok(err instanceof FileStoreError);
    assert.equal(err.code, C.STORE_CLOSED);
    assert.equal(cancelled, true);
    assert.deepEqual(tmpFiles(dir), [], "staging .tmp cleaned after aborted put");
  });
  assert.equal(intervalSpy.mock.callCount(), 0);
});

timed("⑪ dispose during in-flight hanging peekPrefix (<64B prefix then stall) unblocks via core abort with 010", async () => {
  await withHarness({}, async ({ store }) => {
    let secondPull = false;
    let cancelled = false;
    let pulls = 0;
    const src = new ReadableStream({
      pull(c) {
        pulls += 1;
        if (pulls === 1) { c.enqueue(new Uint8Array(10).fill(0x41)); return undefined; }
        secondPull = true;
        return new Promise(() => {});
      },
      cancel() { cancelled = true; },
    });
    const putP = store.put({ kind: "image", stream: src }).then(() => "resolved", (e) => e);
    assert.equal(await pollUntil(() => secondPull), true);
    await store.dispose();
    const err = await Promise.race([putP, sleep(3000).then(() => "timeout")]);
    assert.notEqual(err, "timeout");
    assert.ok(err instanceof FileStoreError);
    assert.equal(err.code, C.STORE_CLOSED);
    assert.equal(cancelled, true);
  });
});

timed("⑪ store lifecycle and full operation sweep never calls setInterval", async (t) => {
  const intervalSpy = t.mock.method(globalThis, "setInterval", () => ({ unref() {}, ref() {}, close() {} }));
  await withHarness({}, async ({ store }) => {
    const { ref } = await store.put({ kind: "image", bytes: FIX.png });
    await store.getBytes(ref);
    await store.retain({ ref, refKind: "message", refId: "1" });
    await store.release({ ref, refKind: "message", refId: "1" });
    await store.verify({ ref });
    await store.stats();
    await store.sweep({ dryRun: true });
    await store.sweep();
  });
  assert.equal(intervalSpy.mock.callCount(), 0);
});

timed("external AbortSignal on export stream stops mid-archive with 009 and leaves store and assets healthy", async () => {
  await withHarness({}, async ({ store }) => {
    const big = new Uint8Array(300_000);
    for (let i = 0; i < big.length; i += 13) big[i] = 0x89;
    const { ref } = await store.put({ kind: "document", bytes: big, contentType: "application/octet-stream" });
    const ac = new AbortController();
    const exp = await store.export({ signal: ac.signal });
    const reader = exp.getReader();
    await reader.read();
    ac.abort();
    const err = await drainUntilErrorStream(reader);
    assert.ok(err instanceof FileStoreError);
    assert.equal(err.code, C.ABORTED);
    assert.equal((await store.getBytes(ref)).bytes.byteLength, big.byteLength);
    assert.equal((await store.stat(ref)).quarantined, false);
  });
});

async function drainUntilErrorStream(reader, maxReads = 500) {
  try {
    for (let i = 0; i < maxReads; i += 1) {
      const { done } = await reader.read();
      if (done) return null;
    }
    return null;
  } catch (error) {
    return error;
  } finally {
    reader.releaseLock();
  }
}

timed("dispose while export stream open settles pending reads without hanging", async () => {
  await withHarness({}, async ({ store }) => {
    await store.put({ kind: "document", bytes: FIX.pdf });
    const exp = await store.export();
    const reader = exp.getReader();
    await reader.read();
    await store.dispose();
    const out = await readAfterDisposeBounded(reader);
    assert.notEqual(out.state, "timeout");
  });
});

timed("module filesStoreModule stays PENDING without host@1, activates on provide and disposes cleanly via kernel", async () => {
  const dir = makeTempDir("roost-mod-pending");
  const rt = createNodeHostRuntime({ dataDir: dir });
  const ctx = createContext();
  try {
    const fiber = ctx.plugin(filesStoreModule, { orphanMinAgeMs: 0 });
    assert.equal(fiber.state, "PENDING");
    assert.equal(ctx.get(CONTRACTS.filesStore), undefined);
    const host = attachNodeFileBackend(rt.host);
    ctx.provide(CONTRACTS.host, host);
    assert.equal(fiber.state, "ACTIVE");
    await fiber.ready;
    const svc = ctx.get(CONTRACTS.filesStore);
    const { ref } = await svc.put({ kind: "image", bytes: FIX.png });
    assert.equal((await svc.getBytes(ref)).size, FIX.png.byteLength);
    await ctx.dispose();
    assert.equal(fiber.state, "DISPOSED");
    assert.equal(ctx.get(CONTRACTS.filesStore), undefined);
    await expectCode({ promise: svc.stats(), code: C.STORE_CLOSED });
  } finally {
    await ctx.dispose().catch(() => undefined);
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

timed("module filesStoreModule duplicate registration rejects 002 and rolls back without clobbering original service", async () => {
  const dir = makeTempDir("roost-mod-dup");
  const rt = createNodeHostRuntime({ dataDir: dir });
  const ctx = createContext();
  try {
    ctx.provide(CONTRACTS.host, attachNodeFileBackend(rt.host));
    const f1 = ctx.plugin(filesStoreModule, { orphanMinAgeMs: 0 });
    assert.equal(f1.state, "ACTIVE");
    const first = ctx.get(CONTRACTS.filesStore);
    assert.throws(() => ctx.plugin(filesStoreModule, { orphanMinAgeMs: 0 }), (e) => e.code === C.INVALID_INPUT);
    assert.equal(ctx.get(CONTRACTS.filesStore), first, "original service instance untouched by failed second apply");
    const { ref } = await first.put({ kind: "image", bytes: FIX.png });
    assert.equal((await first.getBytes(ref)).size, FIX.png.byteLength);
    await ctx.dispose();
    assert.equal(ctx.get(CONTRACTS.filesStore), undefined);
  } finally {
    await ctx.dispose().catch(() => undefined);
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

timed("filesStoreModule with bare hostNodeModule host and omitted backend fails 002 atomically without DB files, then works with explicit backend", async () => {
  const dir = makeTempDir("roost-mod-barehost");
  const ctx = createContext();
  try {
    ctx.plugin(hostNodeModule, { dataDir: dir });
    assert.throws(() => ctx.plugin(filesStoreModule, { orphanMinAgeMs: 0 }), (e) => {
      assert.equal(e.code, C.INVALID_INPUT);
      assert.equal(e.message.includes(dir), false);
      return true;
    });
    assert.equal(ctx.get(CONTRACTS.filesStore), undefined);
    assert.equal(existsSync(join(dir, "filestore")), false, "backend resolution happens before DB open");
    const f = ctx.plugin(filesStoreModule, { backend: createNodeFileBackend({ dataDir: dir }), orphanMinAgeMs: 0 });
    assert.equal(f.state, "ACTIVE");
    const svc = ctx.get(CONTRACTS.filesStore);
    const { ref } = await svc.put({ kind: "image", bytes: FIX.png });
    assert.equal((await svc.getBytes(ref)).size, FIX.png.byteLength);
    await ctx.dispose();
    assert.equal(ctx.get(CONTRACTS.filesStore), undefined);
  } finally {
    await ctx.dispose().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

timed("filesStoreModule apply failure from schema version too new closes DB and registers nothing", async () => {
  const dir = makeTempDir("roost-mod-newerver");
  const seed = reopenStore({ dir });
  await seed.store.put({ kind: "image", bytes: FIX.png });
  await seed.close();
  withRawDb({ dir }, (db) => db.exec("PRAGMA user_version = 42"));
  const ctx = createContext();
  const rt = createNodeHostRuntime({ dataDir: dir });
  try {
    ctx.provide(CONTRACTS.host, attachNodeFileBackend(rt.host));
    assert.throws(() => ctx.plugin(filesStoreModule, { orphanMinAgeMs: 0 }), (e) => {
      assert.equal(e.code, C.IO_ERROR);
      assert.equal(e.message.includes(dir), false);
      return true;
    });
    assert.equal(ctx.get(CONTRACTS.filesStore), undefined);
    assert.equal(existsSync(join(dir, "filestore", "files.sqlite")), true);
  } finally {
    await ctx.dispose().catch(() => undefined);
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

timed("⑪ schema version newer than 1 (module table or user_version) refuses with 001 and preserves original rows and version", async () => {
  for (const mode of ["module", "user_version"]) {
    const dir = makeTempDir(`roost-ver-${mode}`);
    const seed = reopenStore({ dir });
    const { ref } = await seed.store.put({ kind: "document", bytes: FIX.pdf });
    await seed.close();
    withRawDb({ dir }, (db) => {
      if (mode === "module") db.run("UPDATE roost_schema_migrations SET version = 99 WHERE module = 'filestore'");
      else db.exec("PRAGMA user_version = 99");
    });
    const rt = createNodeHostRuntime({ dataDir: dir });
    const host = attachNodeFileBackend(rt.host);
    try {
      expectSyncCode({ run: () => createFileStore({ host }), code: C.IO_ERROR });
      const dbFile = join(dir, "filestore", "files.sqlite");
      renameSync(dbFile, `${dbFile}.checked`);
      renameSync(`${dbFile}.checked`, dbFile);
      const preserved = withRawDb({ dir }, (db) => ({
        n: db.get("SELECT COUNT(*) AS c FROM filestore_asset WHERE id = ?", [ref]).c,
        uv: db.get("PRAGMA user_version").user_version,
        mv: db.get("SELECT version FROM roost_schema_migrations WHERE module = 'filestore'").version,
      }));
      assert.equal(preserved.n, 1);
      if (mode === "module") {
        assert.equal(preserved.mv, 99);
        assert.equal(preserved.uv, 1);
      } else {
        assert.equal(preserved.uv, 99);
        assert.equal(preserved.mv, 1);
      }
    } finally {
      rt.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

timed("⑪ corrupt non-SQLite database file rejected with redacted 001 and handle closed for rename", async () => {
  const dir = makeTempDir("roost-corrupt-db");
  mkdirSync(join(dir, "filestore"), { recursive: true });
  writeFileSync(join(dir, "filestore", "files.sqlite"), Buffer.alloc(4096, 0x58));
  const rt = createNodeHostRuntime({ dataDir: dir });
  try {
    assert.throws(() => createFileStore({ host: attachNodeFileBackend(rt.host) }), (err) => {
      assert.ok(err instanceof FileStoreError);
      assert.equal(err.code, C.IO_ERROR);
      assert.equal(err.message.includes(dir), false);
      assert.equal(err.cause, undefined);
      return true;
    });
    const dbFile = join(dir, "filestore", "files.sqlite");
    renameSync(dbFile, `${dbFile}.renamed`);
    assert.equal(existsSync(`${dbFile}.renamed`), true);
  } finally {
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
