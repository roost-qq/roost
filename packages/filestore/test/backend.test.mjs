// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync,
  promises as fsPromises,
} from "node:fs";
import { join } from "node:path";
import { createNodeFileBackend, attachNodeFileBackend, createNodeHostRuntime } from "@roost/host-node";
import { createFileStore } from "@roost/filestore";
import { BLOB_HEADER_BYTES, encodeBlobHeader } from "@roost/sdk";
import { Sha256 } from "../src/sha256.ts";
import {
  C, FIX, blobFilePath, collectStream, expectCode, expectSyncCode, makeTempDir,
  sha256Hex, streamFromChunks, streamOf, tmpFiles, withHarness,
} from "./helpers.mjs";

function backendIn(dir, subDir) {
  return createNodeFileBackend(subDir === undefined ? { dataDir: dir } : { dataDir: dir, subDir });
}

function shaPathIn(dir, sha, subDir = "filestore") {
  return join(dir, subDir, "blobs", sha.slice(0, 2), sha.slice(2, 4), sha);
}

function writeRawBlobAt(dir, key, storedBytes, subDir = "filestore") {
  const p = shaPathIn(dir, key, subDir);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, storedBytes);
  return p;
}

test("file backend constructor validates dataDir/subDir safely (002) and supports custom nested subDir", () => {
  const dir = makeTempDir("roost-be-ctor");
  try {
    for (const bad of [
      undefined, null, {}, { dataDir: "" }, { dataDir: "   " }, { dataDir: 123 },
      { dataDir: dir, subDir: "../outside" }, { dataDir: dir, subDir: "a/../../b" },
      { dataDir: dir, subDir: "/abs" }, { dataDir: dir, subDir: "C:\\abs" }, { dataDir: dir, subDir: "C:foo" },
      { dataDir: dir, subDir: "a:b" }, { dataDir: dir, subDir: "a/./b" }, { dataDir: dir, subDir: "a/../b" },
      { dataDir: dir, subDir: "a\x00b" }, { dataDir: dir, subDir: "\nfoo" }, { dataDir: dir, subDir: 5 },
    ]) {
      expectSyncCode({ run: () => createNodeFileBackend(bad), code: C.INVALID_INPUT });
    }
    const b = backendIn(dir, "custom/nested");
    assert.equal(b.name, "file");
    assert.equal(existsSync(join(dir, "custom", "nested", "blobs")), false, "lazy directory creation until first op");
    return b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachNodeFileBackend wires default and per-call subDir; bare host without createFileBackend requires explicit backend (002)", async () => {
  const dir = makeTempDir("roost-be-attach");
  const rt = createNodeHostRuntime({ dataDir: dir });
  try {
    expectSyncCode({ run: () => createFileStore({ host: rt.host }), code: C.INVALID_INPUT });
    const wrapped = attachNodeFileBackend(rt.host, { subDir: "wrapped-default" });
    const store = createFileStore({ host: wrapped, orphanMinAgeMs: 0 });
    const { ref } = await store.put({ kind: "image", bytes: FIX.png });
    assert.equal(existsSync(blobFilePath(join(dir, "wrapped-default"), "")), false);
    assert.equal(existsSync(join(dir, "wrapped-default", "blobs", sha256Hex(FIX.png).slice(0, 2), sha256Hex(FIX.png).slice(2, 4), sha256Hex(FIX.png))), true);
    await store.dispose();
    const b1 = wrapped.createFileBackend();
    const b2 = wrapped.createFileBackend({ subDir: "per-call" });
    assert.equal(b1.name, "file");
    assert.equal(b2.name, "file");
  } finally {
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend five-method contract: framing, payload size/stat, sorted list and 0-4 hex prefix filtering", async () => {
  const dir = makeTempDir("roost-be-crud");
  const b = backendIn(dir);
  try {
    const keys = [];
    for (let i = 0; i < 12; i += 1) {
      const bytes = new Uint8Array(100 + i).fill(i + 1);
      const res = await b.put(streamOf(bytes, 13));
      assert.equal(res.size, bytes.byteLength);
      assert.equal(res.storedSize, bytes.byteLength + 10);
      assert.equal(res.deduped, false);
      assert.equal(res.committed, true);
      keys.push(res.key);
    }
    const all = await b.list();
    assert.equal(all.length, 12);
    assert.deepEqual(all, [...all].sort());
    for (const k of all) {
      assert.match(k, /^[0-9a-f]{64}$/);
      const st = await b.stat(k);
      assert.equal(st.storedSize - st.size, BLOB_HEADER_BYTES);
      assert.equal(typeof st.mtimeMs, "number");
    }
    const p2 = (await b.list(all[0].slice(0, 2))).length >= 1;
    assert.equal(p2, true);
    for (const len of [1, 2, 3, 4]) {
      const prefix = all[0].slice(0, len);
      const filtered = await b.list(prefix);
      assert.ok(filtered.length >= 1);
      assert.ok(filtered.every((k) => k.startsWith(prefix)));
      assert.deepEqual(filtered, all.filter((k) => k.startsWith(prefix)));
    }
    writeFileSync(join(dir, "filestore", "blobs", all[0].slice(0, 2), all[0].slice(2, 4), "not-a-sha.txt"), "junk");
    assert.equal((await b.list()).length, 12, "non-sha files ignored by list");

    const someKey = all[0];
    await b.delete(someKey);
    await b.delete(someKey);
    assert.equal(await b.stat(someKey), undefined);
    assert.equal(await b.get(someKey), undefined);
    assert.equal((await b.list()).length, 11);

    const badKeys = ["", "../etc", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), 123, null, undefined, "a/b"];
    for (const k of badKeys) {
      await expectCode({ promise: b.get(k), code: C.INVALID_INPUT });
      await expectCode({ promise: b.stat(k), code: C.INVALID_INPUT });
      await expectCode({ promise: b.delete(k), code: C.INVALID_INPUT });
    }
    for (const badPrefix of ["gg", "abcde", "AB", "a_b", "..", 5, null]) {
      await expectCode({ promise: b.list(badPrefix), code: C.INVALID_INPUT });
    }
    await b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend refuses directory at blob target path on delete (002) and never deletes outside", async () => {
  const dir = makeTempDir("roost-be-deldir");
  const b = backendIn(dir);
  try {
    const key = "c".repeat(64);
    const p = writeRawBlobAt(dir, key, new Uint8Array(20));
    unlinkSync(p);
    mkdirSync(p, { recursive: true });
    await expectCode({ promise: b.delete(key), code: C.INVALID_INPUT });
    assert.equal(lstatSync(p).isDirectory(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend put validates stream, maxBytes, expectedSha256, accept predicate and cancels failed source stream", async () => {
  const dir = makeTempDir("roost-be-putval");
  const b = backendIn(dir);
  try {
    await expectCode({ promise: b.put("not-a-stream"), code: C.INVALID_INPUT });
    for (const maxBytes of [0, -1, 2.5, NaN]) {
      await expectCode({ promise: b.put(streamOf(FIX.text, 4), { maxBytes }), code: C.INVALID_INPUT });
    }
    await expectCode({ promise: b.put(streamOf(FIX.text, 4), { expectedSha256: "bad" }), code: C.INVALID_INPUT });

    const acceptCalls = [];
    const rejected = await b.put(streamOf(FIX.png, 4), { accept: (sha) => { acceptCalls.push(sha); return false; } });
    assert.equal(rejected.committed, false);
    assert.equal(rejected.deduped, false);
    assert.equal(rejected.key, sha256Hex(FIX.png));
    assert.deepEqual(acceptCalls, [sha256Hex(FIX.png)]);
    assert.equal(existsSync(blobFilePath(dir, rejected.key)), false);
    assert.deepEqual(tmpFiles(dir), []);

    await expectCode({ promise: b.put(streamOf(FIX.text, 5), { expectedSha256: "0".repeat(64) }), code: C.INTEGRITY_ERROR });
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.text))), false);

    await expectCode({ promise: b.put(streamOf(new Uint8Array(100), 30), { maxBytes: 50 }), code: C.QUOTA_EXCEEDED });
    assert.deepEqual(tmpFiles(dir), []);

    let cancelCalled = false;
    const badChunks = new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(70).fill(1)); c.enqueue("string-chunk"); },
      cancel() { cancelCalled = true; },
    });
    await expectCode({ promise: b.put(badChunks), code: C.INVALID_INPUT });
    assert.equal(cancelCalled, true);
    assert.deepEqual(tmpFiles(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend never overwrites pre-existing blob: size conflict 004 or same-size keeps original bytes", async () => {
  const dir = makeTempDir("roost-be-noover");
  const b = backendIn(dir);
  try {
    const sha = sha256Hex(FIX.pdf);
    const conflictSize = Buffer.concat([Buffer.from(encodeBlobHeader()), Buffer.from(new Uint8Array(FIX.pdf.byteLength + 5).fill(9))]);
    writeRawBlobAt(dir, sha, conflictSize);
    await expectCode({ promise: b.put(streamOf(FIX.pdf, 5)), code: C.INTEGRITY_ERROR });
    assert.equal(readFileSync(blobFilePath(dir, sha)).equals(conflictSize), true, "conflicting pre-existing file untouched");

    const sentinelPayload = new Uint8Array(FIX.pdf.byteLength).fill(7);
    const sentinel = Buffer.concat([Buffer.from(encodeBlobHeader()), Buffer.from(sentinelPayload)]);
    writeRawBlobAt(dir, sha, sentinel);
    const res = await b.put(streamOf(FIX.pdf, 5));
    assert.equal(res.deduped, true);
    assert.equal(res.committed, true);
    assert.equal(readFileSync(blobFilePath(dir, sha)).equals(sentinel), true, "same-size existing file is never overwritten");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend atomic placement falls back to COPYFILE_EXCL when link unsupported (EPERM/ENOTSUP)", async (t) => {
  const dir = makeTempDir("roost-be-fallback");
  const b = backendIn(dir);
  try {
    const m = t.mock.method(fsPromises, "link", async () => {
      const err = new Error("hard links not permitted on this volume");
      err.code = "ENOTSUP";
      throw err;
    });
    const r = await b.put(streamOf(FIX.png, 4));
    assert.equal(r.deduped, false);
    assert.equal(r.committed, true);
    assert.equal(r.key, sha256Hex(FIX.png));
    assert.equal(existsSync(blobFilePath(dir, r.key)), true);
    m.mock.restore();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend atomic placement handles EEXIST race (deduped) and verifies placed target really exists", async (t) => {
  const dir = makeTempDir("roost-be-eexist");
  const b = backendIn(dir);
  try {
    const m1 = t.mock.method(fsPromises, "link", async (tmp, final) => {
      await fsPromises.copyFile(tmp, final, 1);
      const err = new Error("another writer won race");
      err.code = "EEXIST";
      throw err;
    });
    const r = await b.put(streamOf(FIX.pdf, 7));
    assert.equal(r.deduped, true);
    assert.equal(r.committed, true);
    assert.equal(readFileSync(blobFilePath(dir, r.key)).subarray(10).length, FIX.pdf.byteLength);
    m1.mock.restore();

    const sha2 = sha256Hex(FIX.png);
    const m2 = t.mock.method(fsPromises, "link", async () => {
      const err = new Error("ghost EEXIST without file");
      err.code = "EEXIST";
      throw err;
    });
    void sha2;
    await expectCode({ promise: b.put(streamOf(FIX.png, 5)), code: C.INTEGRITY_ERROR });
    assert.equal(existsSync(blobFilePath(dir, sha2)), false);
    m2.mock.restore();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend COPYFILE_EXCL fallback truly refuses to overwrite a competitor that landed before copyFile", async (t) => {
  const dir = makeTempDir("roost-be-real-excl");
  const b = backendIn(dir);
  const origCopyFile = fsPromises.copyFile.bind(fsPromises);
  const flagsSeen = [];
  try {
    const key = sha256Hex(FIX.png);
    const target = shaPathIn(dir, key);
    const competitorBytes = Buffer.alloc(FIX.png.byteLength + 10, 0x55);
    t.mock.method(fsPromises, "link", async () => {
      const err = new Error("cross-device link");
      err.code = "EXDEV";
      throw err;
    });
    t.mock.method(fsPromises, "copyFile", async (src, dest, mode) => {
      flagsSeen.push(mode);
      if (!existsSync(dest)) writeFileSync(dest, competitorBytes);
      return origCopyFile(src, dest, mode);
    });
    const r = await b.put(streamOf(FIX.png, 7));
    assert.equal(r.deduped, true, "EEXIST from COPYFILE_EXCL treated as concurrent dedup");
    assert.ok(flagsSeen.includes(1), "copyFile invoked with constants.COPYFILE_EXCL (1)");
    assert.equal(readFileSync(target).equals(competitorBytes), true, "real filesystem copyFile did NOT overwrite competitor bytes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend non-fallback link errors (ENOSPC) become redacted 001 and clean tmp", async (t) => {
  const dir = makeTempDir("roost-be-linkio");
  const b = backendIn(dir);
  try {
    t.mock.method(fsPromises, "link", async () => {
      const err = new Error("ENOSPC: no space left on device, link '/secret/path/tmp' -> '/secret/path/final'");
      err.code = "ENOSPC";
      throw err;
    });
    await assert.rejects(b.put(streamOf(FIX.png, 4)), (err) => {
      assert.equal(err.code, C.IO_ERROR);
      assert.equal(err.message.includes("/secret/path"), false);
      assert.equal(err.message.includes("ENOSPC"), false);
      assert.equal(err.cause, undefined);
      return true;
    });
    assert.deepEqual(tmpFiles(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend copyFile fallback EEXIST branch returns deduped=true", async (t) => {
  const dir = makeTempDir("roost-be-copyex");
  const b = backendIn(dir);
  const origCopyFile = fsPromises.copyFile.bind(fsPromises);
  try {
    t.mock.method(fsPromises, "link", async () => {
      const err = new Error("cross-device link");
      err.code = "EXDEV";
      throw err;
    });
    t.mock.method(fsPromises, "copyFile", async (src, dest) => {
      await origCopyFile(src, dest);
      const err = new Error("target exists now");
      err.code = "EEXIST";
      throw err;
    });
    const r = await b.put(streamOf(FIX.jpeg, 5));
    assert.equal(r.deduped, true);
    assert.equal(r.committed, true);
    assert.deepEqual(readFileSync(blobFilePath(dir, sha256Hex(FIX.jpeg))).subarray(10), Buffer.from(FIX.jpeg));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend get fails 004 on bad magic/version/codec/flags/truncated header and releases FileHandle for immediate unlink", async () => {
  const dir = makeTempDir("roost-be-gethdr");
  const b = backendIn(dir);
  try {
    const sha = sha256Hex(FIX.pdf);
    const base = Buffer.concat([Buffer.from(encodeBlobHeader()), Buffer.from(FIX.pdf)]);
    const cases = [Buffer.from("short"), (() => { const c = Buffer.from(base); c[1] = 0x58; return c; })(),
      (() => { const c = Buffer.from(base); c[4] = 9; return c; })(), (() => { const c = Buffer.from(base); c[5] = 2; return c; })(),
      (() => { const c = Buffer.from(base); c[8] = 1; return c; })()];
    for (const raw of cases) {
      const p = writeRawBlobAt(dir, sha, raw);
      await expectCode({ promise: b.get(sha), code: C.INTEGRITY_ERROR });
      unlinkSync(p);
      assert.equal(existsSync(p), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend stream cancel and mid-read abort close underlying FileHandle on Windows (unlink succeeds)", async () => {
  const dir = makeTempDir("roost-be-fdclose");
  const b = backendIn(dir);
  try {
    const big = new Uint8Array(200_000).fill(3);
    const r = await b.put(streamOf(big, 30_000));
    const p = blobFilePath(dir, r.key);

    const g1 = await b.get(r.key);
    const rd1 = g1.stream.getReader();
    const chunk = await rd1.read();
    assert.equal(chunk.value.byteLength, 65_536);
    await rd1.cancel();
    rd1.releaseLock();
    unlinkSync(p);
    assert.equal(existsSync(p), false);

    await b.put(streamOf(big, 30_000));
    const pre = new AbortController();
    pre.abort();
    await expectCode({ promise: b.get(r.key, { signal: pre.signal }), code: C.ABORTED });

    const ac = new AbortController();
    const g2 = await b.get(r.key, { signal: ac.signal });
    const rd2 = g2.stream.getReader();
    await rd2.read();
    ac.abort();
    await assert.rejects(rd2.read(), (e) => e.code === C.ABORTED);
    await rd2.cancel().catch(() => undefined);
    rd2.releaseLock();
    unlinkSync(p);
    assert.equal(existsSync(p), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanupTemps removes only aged .tmp regular files and reports count; validates minAgeMs", async () => {
  const dir = makeTempDir("roost-be-tmpjanitor");
  const b = backendIn(dir);
  try {
    assert.equal(typeof b.cleanupTemps, "function");
    assert.equal(await b.cleanupTemps(0), 0, "missing .tmp directory returns 0");
    await b.put(streamOf(FIX.text, 4));
    const tmpDir = join(dir, "filestore", "blobs", ".tmp");
    writeFileSync(join(tmpDir, "old-1.tmp"), "stale");
    writeFileSync(join(tmpDir, "old-2.tmp"), "stale");
    writeFileSync(join(tmpDir, "fresh.tmp"), "fresh");
    writeFileSync(join(tmpDir, "keep.txt"), "not tmp");
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(tmpDir, "old-1.tmp"), old, old);
    utimesSync(join(tmpDir, "old-2.tmp"), old, old);
    assert.equal(await b.cleanupTemps(60_000), 2);
    assert.deepEqual(readdirSync(tmpDir).sort(), ["fresh.tmp", "keep.txt"]);
    await expectCode({ promise: b.cleanupTemps(-1), code: C.INVALID_INPUT });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function hashInChunks(input, chunkSize) {
  const h = new Sha256();
  for (let off = 0; off < input.byteLength; off += chunkSize) h.update(input.subarray(off, off + chunkSize));
  return h.digestHex();
}

function patternedBytes(len) {
  const input = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) input[i] = (i * 17 + 3) & 0xff;
  return input;
}

function millionAInOddChunks() {
  const million = new Sha256();
  const block = new Uint8Array(997).fill(0x61);
  let rem = 1_000_000;
  while (rem > 0) { million.update(block.subarray(0, Math.min(rem, block.byteLength))); rem -= 997; }
  return million.digestHex();
}

test("pure TypeScript Sha256 matches FIPS vectors and node:crypto across chunk boundaries and is non-destructive on digest", () => {
  assert.equal(new Sha256().digestHex(), createHash("sha256").update("").digest("hex"));
  assert.equal(new Sha256().update(new TextEncoder().encode("abc")).digestHex(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  for (const len of [55, 56, 57, 63, 64, 65, 119, 120, 128]) {
    const input = patternedBytes(len);
    for (const chunkSize of [1, 2, 7, 13, 32, 64, 128]) {
      assert.equal(hashInChunks(input, chunkSize), sha256Hex(input), `len=${len} chunk=${chunkSize}`);
    }
  }
  const h = new Sha256();
  const part1 = new TextEncoder().encode("hello ");
  h.update(part1);
  const mid = h.digestHex();
  assert.equal(h.digestHex(), mid, "digestHex idempotent and non-destructive");
  h.update(new TextEncoder().encode("world"));
  assert.equal(mid, sha256Hex(part1));
  assert.equal(h.digestHex(), sha256Hex(new TextEncoder().encode("hello world")), "continuing update after digestHex works");
  assert.throws(() => h.update("not-uint8"), TypeError);
  assert.equal(millionAInOddChunks(), createHash("sha256").update(Buffer.alloc(1_000_000, 0x61)).digest("hex"));
});

test("host-node backend closes cleanly and supports repeated close()", async () => {
  const dir = makeTempDir("roost-be-close");
  const b = backendIn(dir);
  await b.close();
  await b.close();
  rmSync(dir, { recursive: true, force: true });
});
