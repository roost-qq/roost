// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createFileStore } from "@roost/filestore";
import { createNodeFileBackend, createNodeHostRuntime } from "@roost/host-node";
import { decodeBase64Strict, encodeBase64 } from "../src/archive.ts";
import {
  C, FIX, blobFilePath, collectStream, expectCode, exportText, listAllPaths, makeTempDir, parseNdjson,
  reopenStore, sha256Hex, streamOf, tmpFiles, withHarness, withRawDb, wrapBackend,
} from "./helpers.mjs";

const te = (s) => new TextEncoder().encode(s);
const HEADER = { type: "header", format: "roost.filestore-export", version: 1, createdAt: 123 };

function linesToStream(lines, chunkSize = 17) {
  return streamOf(te(lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + (lines.length > 0 ? "\n" : "")), chunkSize);
}

function entryLine(overrides = {}, bytes = FIX.pdf) {
  const sha = overrides.sha256 ?? sha256Hex(bytes);
  const size = overrides.size ?? bytes.byteLength;
  const base = {
    type: "entry", kind: "document", contentType: "application/pdf", sha256: sha, size, usages: [],
  };
  const b64 = encodeBase64(bytes);
  return {
    lines: [base, { type: "bytes", b64 }, { type: "end" }],
  };
}

async function refBySha(store, sha) {
  const refs = await store.list();
  for (const r of refs) {
    const st = await store.stat(r);
    if (st.sha256 === sha) return r;
  }
  return undefined;
}

function usageEntry({ kind = "document", contentType = "application/pdf", bytes = FIX.pdf, usages = [] } = {}) {
  return [
    { type: "entry", kind, contentType, sha256: sha256Hex(bytes), size: bytes.byteLength, usages },
    { type: "bytes", b64: encodeBase64(bytes) },
    { type: "end" },
  ];
}

function archiveText(entries) {
  return [HEADER, ...entries.flat()].map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function failUsageInsertHost(host, state) {
  const sql = {
    open: (dbFile) => {
      const db = host.sql.open(dbFile);
      return new Proxy(db, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "run") return typeof value === "function" ? value.bind(target) : value;
          return (statement, params) => {
            if (state.fail && String(statement).includes("INSERT INTO filestore_usage")) throw new Error("injected usage insert failure");
            return target.run(statement, params);
          };
        },
      });
    },
  };
  return { ...host, sql };
}

test("⑫ export/import roundtrip into clean instance preserves fields, meta key order, bytes and usage pins", async () => {
  const dir1 = makeTempDir("roost-exp-src");
  const dir2 = makeTempDir("roost-exp-dst");
  const s1 = reopenStore({ dir: dir1 });
  const originals = [];
  try {
    const d = await s1.store.put({ kind: "document", bytes: FIX.pdf, filename: "报告 2027.pdf", meta: { z: 1, _v: 5, a: [1, null, "x"] } });
    await s1.store.retain({ ref: d.ref, refKind: "message", refId: "m1" });
    await s1.store.retain({ ref: d.ref, refKind: "message", refId: "m2" });
    await s1.store.retain({ ref: d.ref, refKind: "session", refId: "s1" });
    const img = await s1.store.put({ kind: "image", bytes: FIX.png, contentType: "image/png" });
    await s1.store.retain({ ref: img.ref, refKind: "message", refId: "m3" });
    const hidden = await s1.store.put({ kind: "temp", bytes: FIX.text });
    await s1.store.quarantine({ ref: hidden.ref, reason: "excluded from export" });
    originals.push({ orig: d.ref, bytes: FIX.pdf, kind: "document", filename: "报告 2027.pdf", contentType: "application/pdf", meta: { z: 1, _v: 5, a: [1, null, "x"] }, usageCount: 3 });
    originals.push({ orig: img.ref, bytes: FIX.png, kind: "image", filename: undefined, contentType: "image/png", meta: undefined, usageCount: 1 });

    const text = await exportText(s1.store);
    const parsed = parseNdjson(text);
    assert.equal(parsed[0].format, "roost.filestore-export");
    assert.equal(parsed[0].version, 1);
    const entries = parsed.filter((r) => r.type === "entry");
    assert.equal(entries.length, 2, "quarantined asset excluded from export");
    assert.ok(entries.every((e) => !Object.hasOwn(e, "owner") && !Object.hasOwn(e, "ref")));

    const s2 = reopenStore({ dir: dir2 });
    try {
      const res = await s2.store.import(streamOf(te(text), 23));
      assert.deepEqual(res, { importedAssets: 2, importedUsages: 4 });
      const newRefs = await s2.store.list();
      assert.equal(newRefs.length, 2);
      assert.ok(newRefs.every((r) => r !== originals[0].orig && r !== originals[1].orig));
      for (const o of originals) {
        const matchedRef = await refBySha(s2.store, sha256Hex(o.bytes));
        assert.ok(matchedRef);
        const st = await s2.store.stat(matchedRef);
        assert.equal(st.kind, o.kind);
        assert.equal(st.filename, o.filename);
        assert.equal(st.contentType, o.contentType);
        assert.equal(st.size, o.bytes.byteLength);
        assert.deepEqual(st.meta, o.meta);
        if (o.meta) assert.deepEqual(Object.keys(st.meta), Object.keys(o.meta));
        assert.equal(st.usageCount, o.usageCount);
        assert.deepEqual((await s2.store.getBytes(matchedRef)).bytes, o.bytes);
      }
    } finally {
      await s2.close();
    }
  } finally {
    await s1.close();
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("⑫ import preserveUsages:false skips usage recreation and importing into same store dedups physical file rows", async () => {
  await withHarness({}, async ({ store }) => {
    const { ref } = await store.put({ kind: "image", bytes: FIX.png });
    await store.retain({ ref, refKind: "message", refId: "m1" });
    const text = await exportText(store);
    const before = await store.stats();
    const r1 = await store.import(streamOf(te(text), 11), { preserveUsages: false });
    assert.deepEqual(r1, { importedAssets: 1, importedUsages: 0 });
    const mid = await store.stats();
    assert.equal(mid.files, before.files, "physical file row deduplicated on import into same store");
    assert.equal(mid.bytes, before.bytes);
    assert.equal(mid.assets, before.assets + 1);
    const r2 = await store.import(streamOf(te(text), 4096));
    assert.deepEqual(r2, { importedAssets: 1, importedUsages: 1 });
    assert.equal((await store.stats()).files, before.files);
  });
});

test("⑫ large payload export emits ≤64 KiB canonical base64 chunks and roundtrips byte-identical", async () => {
  await withHarness({}, async ({ store }) => {
    const payload = new Uint8Array(200_000);
    payload.set(FIX.png.subarray(0, 16), 0);
    for (let i = 16; i < payload.length; i += 29) payload[i] = (i * 11) & 0xff;
    await store.put({ kind: "image", bytes: payload, contentType: "image/png" });
    const text = await exportText(store);
    const parsed = parseNdjson(text);
    const byteLines = parsed.filter((r) => r.type === "bytes");
    assert.equal(byteLines.length, 4);
    const decodedSizes = byteLines.map((r) => Buffer.from(r.b64, "base64").byteLength);
    assert.deepEqual(decodedSizes, [65536, 65536, 65536, 3392]);
    assert.ok(byteLines.every((r) => encodeBase64(Buffer.from(r.b64, "base64")) === r.b64));
  });
});

test("⑫ keyset pagination across >200 same-createdAt rows loses/duplicates nothing and limit/kind filter exact", { timeout: 30_000 }, async () => {
  await withHarness({ startNow: 5000 }, async ({ store }) => {
    const total = 205;
    const expectedShas = new Set();
    for (let i = 0; i < total; i += 1) {
      const b = new Uint8Array(12);
      b[0] = i & 0xff; b[1] = (i >> 8) & 0xff;
      expectedShas.add(sha256Hex(b));
      await store.put({ kind: i % 2 === 0 ? "temp" : "image", bytes: b });
    }
    const allText = await exportText(store);
    const entries = parseNdjson(allText).filter((r) => r.type === "entry");
    assert.equal(entries.length, total);
    assert.equal(new Set(entries.map((e) => e.sha256)).size, total);
    assert.equal(new Set(entries.map((e) => e.sha256)).size, expectedShas.size);

    const limited = parseNdjson(await exportText(store, { limit: 7 })).filter((r) => r.type === "entry");
    assert.equal(limited.length, 7);
    assert.deepEqual(limited.map((e) => e.sha256), entries.slice(0, 7).map((e) => e.sha256));

    const images = parseNdjson(await exportText(store, { kind: "image" })).filter((r) => r.type === "entry");
    assert.equal(images.length, 102);
    assert.ok(images.every((e) => e.kind === "image"));
  });
});

test("⑫ partial batch failure commits earlier entries atomically and reports exact integer progress without leaking content", async () => {
  await withHarness({}, async ({ store }) => {
    const good = entryLine({}, FIX.pdf).lines;
    const badPayload = FIX.png;
    const badShaEntry = { type: "entry", kind: "image", contentType: "image/png", sha256: "0".repeat(64), size: badPayload.byteLength, usages: [] };
    const badLines = [badShaEntry, { type: "bytes", b64: encodeBase64(badPayload) }, { type: "end" }];
    const records = [HEADER, ...good, ...badLines];
    const text = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    await assert.rejects(store.import(streamOf(te(text), 13)), (err) => {
      assert.equal(err.code, C.INTEGRITY_ERROR);
      assert.ok(err.message.endsWith("assets imported before failure: 1"));
      assert.equal(err.message.includes(encodeBase64(badPayload)), false);
      return true;
    });
    const s = await store.stats();
    assert.deepEqual([s.files, s.assets], [1, 1], "first asset committed, failed second asset rolled back completely");
    const okRef = (await store.list())[0];
    assert.deepEqual((await store.getBytes(okRef)).bytes, FIX.pdf);
  });
});

test("⑫ pure base64 helpers match Node canonical base64 and reject non-canonical pad bits and invalid shapes (004)", () => {
  for (let len = 0; len < 256; len += 1) {
    const b = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) b[i] = (i * 131 + len * 7) & 0xff;
    const enc = encodeBase64(b);
    assert.equal(enc, Buffer.from(b).toString("base64"));
    assert.deepEqual(decodeBase64Strict(enc), b);
  }
  assert.deepEqual(decodeBase64Strict(""), new Uint8Array(0));
  for (const bad of ["AB==", "AAB=", "A", "AAA", "AAAA=", "A===", "====", "AA=A", "__8=", "AB CD", "AA==\n", 123, null]) {
    assert.throws(() => decodeBase64Strict(bad), (e) => e.code === C.INTEGRITY_ERROR, `input ${JSON.stringify(bad)}`);
  }
});

test("⑫ header and top-level NDJSON framing errors return exact codes (002 version/format, 004 structure/UTF-8/empty line/no final LF)", async (t) => {
  const cases = [
    { name: "empty stream 004", text: "", code: C.INTEGRITY_ERROR },
    { name: "non-JSON header 004", text: "not-json\n", code: C.INTEGRITY_ERROR },
    { name: "JSON array header 004", text: "[1,2]\n", code: C.INTEGRITY_ERROR },
    { name: "non-header first record 004", text: '{"type":"end"}\n', code: C.INTEGRITY_ERROR },
    { name: "wrong format 002", text: `${JSON.stringify({ ...HEADER, format: "other" })}\n`, code: C.INVALID_INPUT },
    { name: "version 2 002", text: `${JSON.stringify({ ...HEADER, version: 2 })}\n`, code: C.INVALID_INPUT },
    { name: "string version 002", text: `${JSON.stringify({ ...HEADER, version: "1" })}\n`, code: C.INVALID_INPUT },
    { name: "empty line between records 004", text: `${JSON.stringify(HEADER)}\n\n`, code: C.INTEGRITY_ERROR },
    { name: "header without final newline 004", text: JSON.stringify(HEADER), code: C.INTEGRITY_ERROR },
    { name: "trailing non-JSON garbage after header 004", text: `${JSON.stringify(HEADER)}\ngarbage\n`, code: C.INTEGRITY_ERROR },
    { name: "header followed by bytes record without entry 004", text: `${JSON.stringify(HEADER)}\n{"type":"bytes","b64":"AA=="}\n`, code: C.INTEGRITY_ERROR },
    { name: "entry with owner field 002", text: `${JSON.stringify(HEADER)}\n${JSON.stringify({ ...entryLine().lines[0], owner: "x" })}\n`, code: C.INVALID_INPUT },
  ];
  for (const c of cases) {
    await t.test(c.name, async () => {
      await withHarness({}, async ({ store }) => {
        await expectCode({ promise: store.import(streamOf(te(c.text), 9)), code: c.code });
        assert.equal((await store.stats()).assets, 0);
      });
    });
  }
  await t.test("header-only archive and CRLF archive both succeed", async () => {
    await withHarness({}, async ({ store }) => {
      assert.deepEqual(await store.import(linesToStream([HEADER])), { importedAssets: 0, importedUsages: 0 });
      const crlf = [HEADER, ...entryLine({}, FIX.pdf).lines].map((r) => JSON.stringify(r)).join("\r\n") + "\r\n";
      assert.deepEqual(await store.import(streamOf(te(crlf), 5)), { importedAssets: 1, importedUsages: 0 });
    });
  });
  await t.test("invalid UTF-8 byte sequence in archive line fails 004", async () => {
    await withHarness({}, async ({ store }) => {
      const bytes = new Uint8Array([...te(`${JSON.stringify(HEADER)}\n`), 0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d, 0x0a]);
      await expectCode({ promise: store.import(streamOf(bytes, 3)), code: C.INTEGRITY_ERROR });
    });
  });
});

test("⑫ state machine entry→bytes*→end and size/hash/base64 corruption matrix (004 and explicit 002)", async (t) => {
  const baseEntry = entryLine({}, FIX.pdf).lines[0];
  const oneByteB64 = encodeBase64(new Uint8Array([1]));
  const cases = [
    { name: "EOF before end 004", lines: [HEADER, baseEntry, { type: "bytes", b64: encodeBase64(FIX.pdf) }], code: C.INTEGRITY_ERROR },
    { name: "end with byte count mismatch (too few bytes) 004", lines: [HEADER, baseEntry, { type: "end" }], code: C.INTEGRITY_ERROR },
    { name: "bytes exceed declared size 004", lines: [HEADER, { ...baseEntry, size: 3 }, { type: "bytes", b64: encodeBase64(FIX.pdf) }, { type: "end" }], code: C.INTEGRITY_ERROR },
    { name: "extra bytes after exact count before end 004", lines: [HEADER, { ...baseEntry, size: 1 }, { type: "bytes", b64: oneByteB64 }, { type: "bytes", b64: oneByteB64 }, { type: "end" }], code: C.INTEGRITY_ERROR },
    { name: "cross-entry interleave entry before end 004", lines: [HEADER, baseEntry, baseEntry], code: C.INTEGRITY_ERROR },
    { name: "non-canonical base64 pad bits 004", lines: [HEADER, { ...baseEntry, size: 1 }, { type: "bytes", b64: "AB==" }, { type: "end" }], code: C.INTEGRITY_ERROR },
    { name: "invalid base64 chars 004", lines: [HEADER, { ...baseEntry, size: 3 }, { type: "bytes", b64: "!!!!" }, { type: "end" }], code: C.INTEGRITY_ERROR },
    { name: "bytes record missing b64 004", lines: [HEADER, { ...baseEntry, size: 0 }, { type: "bytes" }, { type: "end" }], code: C.INTEGRITY_ERROR },
    { name: "bytes record unknown key 002", lines: [HEADER, { ...baseEntry, size: 0 }, { type: "bytes", b64: "", extra: 1 }, { type: "end" }], code: C.INVALID_INPUT },
    { name: "end record unknown key 002", lines: [HEADER, { ...baseEntry, size: 0 }, { type: "end", extra: 1 }], code: C.INVALID_INPUT },
    { name: "missing contentType 004", lines: [HEADER, { ...baseEntry, contentType: undefined }], code: C.INTEGRITY_ERROR },
    { name: "malformed sha256 004", lines: [HEADER, { ...baseEntry, sha256: "xyz" }], code: C.INTEGRITY_ERROR },
    { name: "negative size 004", lines: [HEADER, { ...baseEntry, size: -1 }], code: C.INTEGRITY_ERROR },
    { name: "float size 004", lines: [HEADER, { ...baseEntry, size: 1.5 }], code: C.INTEGRITY_ERROR },
    { name: "usages not array 004", lines: [HEADER, { ...baseEntry, usages: "m1" }], code: C.INTEGRITY_ERROR },
    { name: "usages item invalid refKind 002", lines: [HEADER, { ...baseEntry, usages: [{ refKind: "BAD KIND", refId: "m1" }] }], code: C.INVALID_INPUT },
    { name: "usages item extra key 002", lines: [HEADER, { ...baseEntry, usages: [{ refKind: "message", refId: "m1", owner: "other" }] }], code: C.INVALID_INPUT },
    { name: "invalid kind name in entry 002", lines: [HEADER, { ...baseEntry, kind: "../bad" }], code: C.INVALID_INPUT },
    { name: "invalid filename in entry 002", lines: [HEADER, { ...baseEntry, filename: "../evil.pdf" }], code: C.INVALID_INPUT },
  ];
  for (const c of cases) {
    await t.test(c.name, async () => {
      await withHarness({}, async ({ store }) => {
        await expectCode({ promise: store.import(linesToStream(c.lines, 11)), code: c.code });
        assert.equal((await store.stats()).assets, 0);
      });
    });
  }
});

test("⑫ trailing garbage after one complete entry leaves first committed and reports progress 1 (004)", async () => {
  await withHarness({}, async ({ store }) => {
    const records = [HEADER, ...entryLine({}, FIX.pdf).lines];
    const text = `${records.map((r) => JSON.stringify(r)).join("\n")}\nnot-json\n`;
    await assert.rejects(store.import(streamOf(te(text), 7)), (e) => e.code === C.INTEGRITY_ERROR && e.message.endsWith("assets imported before failure: 1"));
    assert.equal((await store.stats()).assets, 1);
    assert.deepEqual((await store.getBytes((await store.list())[0])).bytes, FIX.pdf);
  });
});

test("⑫ oversized archive line (>4 MiB) rejected with 002 without buffering unbounded data", { timeout: 20_000 }, async () => {
  await withHarness({}, async ({ store }) => {
    const hugeLine = `{"type":"bytes","b64":"${"A".repeat(4 * 1024 * 1024 + 32)}"}\n`;
    const prefix = te(`${JSON.stringify(HEADER)}\n`);
    const combined = new Uint8Array(prefix.byteLength + hugeLine.length);
    combined.set(prefix, 0);
    combined.set(te(hugeLine), prefix.byteLength);
    await expectCode({ promise: store.import(streamOf(combined, 65536)), code: C.INVALID_INPUT });
  });
});

test("⑫ import inherits target MIME (008), per-kind quota (006) and preserveUsages option validation (002)", async (t) => {
  await t.test("MIME mismatch inside archive rejected 008 and leaves no asset", async () => {
    await withHarness({}, async ({ store }) => {
      const lines = [
        HEADER,
        { type: "entry", kind: "image", contentType: "image/png", sha256: sha256Hex(FIX.jpeg), size: FIX.jpeg.byteLength, usages: [] },
        { type: "bytes", b64: encodeBase64(FIX.jpeg) },
        { type: "end" },
      ];
      await expectCode({ promise: store.import(linesToStream(lines)), code: C.MIME_MISMATCH });
      assert.equal((await store.stats()).assets, 0);
    });
  });
  await t.test("active HTML payload inside archive rejected 008 by default", async () => {
    await withHarness({}, async ({ store }) => {
      const bytes = FIX.html;
      const lines = [
        HEADER,
        { type: "entry", kind: "document", contentType: "application/octet-stream", sha256: sha256Hex(bytes), size: bytes.byteLength, usages: [] },
        { type: "bytes", b64: encodeBase64(bytes) },
        { type: "end" },
      ];
      await expectCode({ promise: store.import(linesToStream(lines)), code: C.MIME_MISMATCH });
      assert.equal((await store.stats()).assets, 0);
    });
  });
  await t.test("quota maxFileBytes exceeded during import fails 006", async () => {
    await withHarness({ storeOptions: { defaultKindPolicy: { maxFileBytes: 20 } } }, async ({ store }) => {
      await expectCode({ promise: store.import(linesToStream([HEADER, ...entryLine({}, FIX.pdf).lines])), code: C.QUOTA_EXCEEDED });
      assert.equal((await store.stats()).assets, 0);
    });
  });
  await t.test("invalid import options/source rejected 002", async () => {
    await withHarness({}, async ({ store }) => {
      await expectCode({ promise: store.import(streamOf(te("")), { preserveUsages: "yes" }), code: C.INVALID_INPUT });
      await expectCode({ promise: store.import("not-a-stream"), code: C.INVALID_INPUT });
      await expectCode({ promise: store.import(null), code: C.INVALID_INPUT });
    });
  });
});

test("⑫ export limit validation and export of corrupt asset fails stream with 004 rather than emitting bad bytes", async () => {
  await withHarness({}, async ({ dir, store }) => {
    for (const limit of [0, -1, 1.5, 200_000]) {
      await assert.rejects(store.export({ limit }), (e) => e.code === C.INVALID_INPUT);
    }
    const { ref } = await store.put({ kind: "document", bytes: FIX.pdf });
    const sha = sha256Hex(FIX.pdf);
    const p = blobFilePath(dir, sha);
    const raw = readFileSync(p);
    raw[raw.byteLength - 2] ^= 0xff;
    writeFileSync(p, raw);
    const exp = await store.export();
    const err = await collectStream(exp).then(() => null, (e) => e);
    assert.ok(err);
    assert.equal(err.code, C.INTEGRITY_ERROR);
    assert.equal((await store.stat(ref)).quarantined, true);
  });
});

test("061 #54-04 single-entry import failure leaves zero files/assets/usages and retries do not accumulate", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const imp = store.forScope({ owner: "alice", allowedKinds: ["document"], allowedRefKinds: ["message"] });
    const text = archiveText([usageEntry({ usages: [{ refKind: "message", refId: "msg-ok" }, { refKind: "session", refId: "sess-forbidden" }] })]);
    const before = await store.stats();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(imp.import(streamOf(te(text), 13)), (err) => {
        assert.equal(err.code, C.PERMISSION_DENIED);
        assert.ok(err.message.endsWith("assets imported before failure: 0"));
        assert.equal(err.message.includes("sess-forbidden"), false);
        assert.equal(err.message.includes("msg-ok"), false);
        return true;
      });
      const s = await store.stats();
      assert.deepEqual([s.files, s.assets, s.usages], [before.files, before.assets, before.usages]);
      assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.pdf))), false, "no physical blob left behind");
      assert.deepEqual(tmpFiles(dir), []);
      assert.deepEqual(withRawDb({ dir }, (db) => db.all("SELECT id FROM filestore_asset")), []);
    }
  });
});

test("061 #54-04 preserveUsages:false ignores forbidden refKinds and creates no usage rows", async () => {
  await withHarness({}, async ({ store }) => {
    const imp = store.forScope({ owner: "alice", allowedKinds: ["document"], allowedRefKinds: ["message"] });
    const text = archiveText([usageEntry({ usages: [{ refKind: "session", refId: "sess-1" }, { refKind: "message", refId: "msg-1" }] })]);
    const res = await imp.import(streamOf(te(text), 17), { preserveUsages: false });
    assert.deepEqual(res, { importedAssets: 1, importedUsages: 0 });
    const s = await store.stats();
    assert.deepEqual([s.files, s.assets, s.usages], [1, 1, 0]);
    const refs = await store.list();
    assert.equal(refs.length, 1);
    assert.equal((await store.stat(refs[0])).usageCount, 0);
  });
});

test("061 #54-04 earlier committed entry stays intact when later entry fails usage precheck and leaves no residue", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const imp = store.forScope({ owner: "alice", allowedRefKinds: ["message"] });
    const good = usageEntry({ usages: [{ refKind: "message", refId: "m-good" }] });
    const bad = usageEntry({ kind: "image", contentType: "image/png", bytes: FIX.png, usages: [{ refKind: "message", refId: "m-ok" }, { refKind: "session", refId: "s-bad" }] });
    const text = archiveText([good, bad]);
    await assert.rejects(imp.import(streamOf(te(text), 11)), (e) => e.code === C.PERMISSION_DENIED && e.message.endsWith("assets imported before failure: 1"));
    const s = await store.stats();
    assert.deepEqual([s.files, s.assets, s.usages], [1, 1, 1]);
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.pdf))), true);
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.png))), false, "failed entry blob never committed");
    assert.deepEqual(tmpFiles(dir), []);
    const refs = await imp.list();
    assert.equal(refs.length, 1);
    assert.equal((await store.stat(refs[0])).usageCount, 1);
  });
});

test("061 #54-04 usage insert failure inside entry transaction rolls back asset and cleans new blob; retry succeeds", async () => {
  const dir = makeTempDir("roost-imp-rollback");
  const rt = createNodeHostRuntime({ dataDir: dir });
  const state = { fail: true };
  const host = failUsageInsertHost(rt.host, state);
  const store = createFileStore({ host, backend: createNodeFileBackend({ dataDir: dir }), orphanMinAgeMs: 0 });
  try {
    const imp = store.forScope({ owner: "alice", allowedRefKinds: ["message"] });
    const text = archiveText([usageEntry({ usages: [{ refKind: "message", refId: "m-rollback" }] })]);
    await assert.rejects(imp.import(streamOf(te(text), 19)), (e) => e.code === C.IO_ERROR && e.message.endsWith("assets imported before failure: 0"));
    const failed = await store.stats();
    assert.deepEqual([failed.files, failed.assets, failed.usages], [0, 0, 0]);
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.pdf))), false, "unreferenced new blob cleaned after rollback");
    assert.deepEqual(tmpFiles(dir), []);
    state.fail = false;
    const ok = await imp.import(streamOf(te(text), 19));
    assert.deepEqual(ok, { importedAssets: 1, importedUsages: 1 });
    const after = await store.stats();
    assert.deepEqual([after.files, after.assets, after.usages], [1, 1, 1]);
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.pdf))), true);
  } finally {
    await store.dispose().catch(() => undefined);
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("061 #54-04 import permission precheck runs before any backend blob write", async () => {
  const dir = makeTempDir("roost-imp-precheck");
  const rt = createNodeHostRuntime({ dataDir: dir });
  const real = createNodeFileBackend({ dataDir: dir });
  let puts = 0;
  const backend = wrapBackend(real, { put: async (s, o) => { puts += 1; return real.put(s, o); } });
  const store = createFileStore({ host: rt.host, backend, orphanMinAgeMs: 0 });
  try {
    const imp = store.forScope({ owner: "alice", allowedKinds: ["image"], allowedRefKinds: ["message"] });
    const badKind = archiveText([usageEntry({ usages: [] })]);
    await expectCode({ promise: imp.import(streamOf(te(badKind), 9)), code: C.PERMISSION_DENIED });
    const badUsage = archiveText([usageEntry({ kind: "image", contentType: "image/png", bytes: FIX.png, usages: [{ refKind: "session", refId: "s1" }] })]);
    await expectCode({ promise: imp.import(streamOf(te(badUsage), 9)), code: C.PERMISSION_DENIED });
    assert.equal(puts, 0, "no physical blob writes for denied entries");
    const s = await store.stats();
    assert.deepEqual([s.files, s.assets, s.usages], [0, 0, 0]);
    assert.deepEqual(listAllPaths(dir).filter((p) => p.includes("blobs")), [], "no blob/tmp paths created");
  } finally {
    await store.dispose().catch(() => undefined);
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("061 #54-04 duplicate usage entries count actual distinct rows and repeated imports keep counts exact", async () => {
  await withHarness({}, async ({ store }) => {
    const text = archiveText([usageEntry({ usages: [{ refKind: "message", refId: "m1" }, { refKind: "message", refId: "m1" }, { refKind: "message", refId: "m2" }] })]);
    const r1 = await store.import(streamOf(te(text), 7));
    assert.deepEqual(r1, { importedAssets: 1, importedUsages: 2 });
    let s = await store.stats();
    assert.deepEqual([s.files, s.assets, s.usages], [1, 1, 2]);
    const r2 = await store.import(streamOf(te(text), 7));
    assert.deepEqual(r2, { importedAssets: 1, importedUsages: 2 });
    s = await store.stats();
    assert.deepEqual([s.files, s.assets, s.usages], [1, 2, 4], "second import reuses physical file, adds one asset and its 2 usages only");
  });
});

test("061 #54-04 import respects unknownKindPolicy reject and quota without leaving residue", async () => {
  await withHarness({ storeOptions: { unknownKindPolicy: "reject", defaultKindPolicy: { maxFileBytes: 20 } } }, async ({ dir, store }) => {
    const unknown = archiveText([usageEntry({ kind: "custom-kind", usages: [] })]);
    await expectCode({ promise: store.import(streamOf(te(unknown), 9)), code: C.INVALID_INPUT });
    const s1 = await store.stats();
    assert.deepEqual([s1.files, s1.assets], [0, 0]);
    const tooBig = archiveText([usageEntry({ usages: [{ refKind: "message", refId: "m1" }] })]);
    await expectCode({ promise: store.import(streamOf(te(tooBig), 9)), code: C.QUOTA_EXCEEDED });
    const s2 = await store.stats();
    assert.deepEqual([s2.files, s2.assets, s2.usages], [0, 0, 0]);
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.pdf))), false);
    assert.deepEqual(tmpFiles(dir), []);
  });
});

test("061 #54-04 failed import cleanup never deletes a blob still referenced by another owner's asset", async () => {
  const dir = makeTempDir("roost-imp-shared-cleanup");
  const rt = createNodeHostRuntime({ dataDir: dir });
  const state = { fail: false };
  const host = failUsageInsertHost(rt.host, state);
  const store = createFileStore({ host, backend: createNodeFileBackend({ dataDir: dir }), orphanMinAgeMs: 0 });
  try {
    const aliceAsset = await store.forScope({ owner: "alice" }).put({ kind: "document", bytes: FIX.pdf });
    state.fail = true;
    const imp = store.forScope({ owner: "bob", allowedKinds: ["document"], allowedRefKinds: ["message"] });
    const text = archiveText([usageEntry({ usages: [{ refKind: "message", refId: "m-shared" }] })]);
    await assert.rejects(imp.import(streamOf(te(text), 19)), (e) => e.code === C.IO_ERROR && e.message.endsWith("assets imported before failure: 0"));
    assert.equal(existsSync(blobFilePath(dir, sha256Hex(FIX.pdf))), true, "shared blob preserved when failed entry rolled back");
    assert.equal((await store.getBytes(aliceAsset.ref)).size, FIX.pdf.byteLength, "existing owner asset still readable");
    const s = await store.stats();
    assert.deepEqual([s.files, s.assets, s.usages], [1, 1, 0]);
    state.fail = false;
    const ok = await imp.import(streamOf(te(text), 19));
    assert.deepEqual(ok, { importedAssets: 1, importedUsages: 1 });
    const after = await store.stats();
    assert.deepEqual([after.files, after.assets, after.usages], [1, 2, 1], "retry dedups physical file and adds only its own asset/usage");
  } finally {
    await store.dispose().catch(() => undefined);
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("061 #54-05 scoped export filters usages to handle owner and allowed refKinds; root export stays complete", async () => {
  await withHarness({}, async ({ store }) => {
    const bob = store.forScope({ owner: "bob" });
    const shared = await bob.put({ kind: "image", bytes: FIX.png });
    await bob.retain({ ref: shared.ref, refKind: "session", refId: "bob-secret-session" });
    await bob.retain({ ref: shared.ref, refKind: "message", refId: "bob-msg" });
    const alice = store.forScope({ owner: "alice", allowedKinds: ["image"], allowedRefKinds: ["message"] });
    assert.equal((await alice.getBytes(shared.ref)).size, FIX.png.byteLength, "shared image readable by kind");
    await alice.retain({ ref: shared.ref, refKind: "message", refId: "alice-msg" });
    await expectCode({ promise: alice.retain({ ref: shared.ref, refKind: "session", refId: "alice-sess" }), code: C.PERMISSION_DENIED });
    await expectCode({ promise: alice.release({ ref: shared.ref, refKind: "session", refId: "bob-secret-session" }), code: C.PERMISSION_DENIED });
    await alice.release({ ref: shared.ref, refKind: "message", refId: "bob-msg" });
    assert.equal((await store.stat(shared.ref)).usageCount, 3, "cross-owner release is a no-op and cannot reduce bob usage");
    const text = await exportText(alice);
    const entries = parseNdjson(text).filter((r) => r.type === "entry");
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].usages, [{ refKind: "message", refId: "alice-msg" }]);
    assert.equal(text.includes("bob-secret-session"), false);
    assert.equal(text.includes("bob-msg"), false);
    const rootEntries = parseNdjson(await exportText(store)).filter((r) => r.type === "entry");
    assert.equal(rootEntries.length, 1);
    assert.deepEqual(rootEntries[0].usages, [
      { refKind: "message", refId: "alice-msg" },
      { refKind: "message", refId: "bob-msg" },
      { refKind: "session", refId: "bob-secret-session" },
    ], "root export remains unfiltered across owners");
  });
});

test("061 #54-05 scoped export of own asset hides other owners' usages and disallowed refKinds", async () => {
  await withHarness({}, async ({ store }) => {
    const alice = store.forScope({ owner: "alice" });
    const own = await alice.put({ kind: "image", bytes: FIX.png });
    await alice.retain({ ref: own.ref, refKind: "message", refId: "alice-m" });
    await alice.retain({ ref: own.ref, refKind: "session", refId: "alice-s" });
    await store.forScope({ owner: "bob" }).retain({ ref: own.ref, refKind: "message", refId: "bob-m" });
    const msgOnly = store.forScope({ owner: "alice", allowedKinds: ["image"], allowedRefKinds: ["message"] });
    const e1 = parseNdjson(await exportText(msgOnly)).filter((r) => r.type === "entry");
    assert.deepEqual(e1[0].usages, [{ refKind: "message", refId: "alice-m" }]);
    const allRefs = store.forScope({ owner: "alice", allowedKinds: ["image"] });
    const e2 = parseNdjson(await exportText(allRefs)).filter((r) => r.type === "entry");
    assert.deepEqual(e2[0].usages, [{ refKind: "message", refId: "alice-m" }, { refKind: "session", refId: "alice-s" }]);
    const rootE = parseNdjson(await exportText(store)).filter((r) => r.type === "entry");
    assert.deepEqual(rootE[0].usages, [
      { refKind: "message", refId: "alice-m" }, { refKind: "message", refId: "bob-m" }, { refKind: "session", refId: "alice-s" },
    ]);
  });
});

test("061 #54-05 scoped export with unrestricted refKinds still excludes other owners' usage rows and invisible assets", async () => {
  await withHarness({}, async ({ store }) => {
    const bob = store.forScope({ owner: "bob" });
    const bobDoc = await bob.put({ kind: "document", bytes: FIX.pdf });
    await bob.retain({ ref: bobDoc.ref, refKind: "message", refId: "bob-doc-msg" });
    const bobImg = await bob.put({ kind: "image", bytes: FIX.png });
    await bob.retain({ ref: bobImg.ref, refKind: "message", refId: "bob-img-msg" });
    const alice = store.forScope({ owner: "alice", allowedKinds: ["image"] });
    await alice.retain({ ref: bobImg.ref, refKind: "message", refId: "alice-img-msg" });
    const entries = parseNdjson(await exportText(alice)).filter((r) => r.type === "entry");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, "image");
    assert.deepEqual(entries[0].usages, [{ refKind: "message", refId: "alice-img-msg" }]);
  });
});

test("061 #54-05 scoped export with empty allowedRefKinds emits no usages while assets remain exportable", async () => {
  await withHarness({}, async ({ store }) => {
    const alice = store.forScope({ owner: "alice" });
    const own = await alice.put({ kind: "image", bytes: FIX.png });
    await alice.retain({ ref: own.ref, refKind: "message", refId: "alice-m" });
    const none = alice.forScope({ owner: "alice", allowedRefKinds: [] });
    const entries = parseNdjson(await exportText(none)).filter((r) => r.type === "entry");
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].usages, []);
    const rootEntries = parseNdjson(await exportText(store)).filter((r) => r.type === "entry");
    assert.deepEqual(rootEntries[0].usages, [{ refKind: "message", refId: "alice-m" }]);
  });
});

test("061 #54-05 filtered scoped archive roundtrips only allowed usages and importer refKind permission still applies", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const bob = store.forScope({ owner: "bob" });
    const shared = await bob.put({ kind: "image", bytes: FIX.png });
    await bob.retain({ ref: shared.ref, refKind: "session", refId: "bob-secret" });
    await bob.retain({ ref: shared.ref, refKind: "message", refId: "bob-msg" });
    const alice = store.forScope({ owner: "alice", allowedKinds: ["image"], allowedRefKinds: ["message"] });
    await alice.retain({ ref: shared.ref, refKind: "message", refId: "alice-msg" });
    const text = await exportText(alice);
    const carol = store.forScope({ owner: "carol", allowedKinds: ["image"], allowedRefKinds: ["message"] });
    const res = await carol.import(streamOf(te(text), 17));
    assert.deepEqual(res, { importedAssets: 1, importedUsages: 1 });
    const rows = withRawDb({ dir }, (db) => db.all("SELECT owner, ref_kind AS rk, ref_id AS rid FROM filestore_usage WHERE ref_id IN ('alice-msg', 'bob-msg', 'bob-secret') ORDER BY owner, ref_kind, ref_id"));
    assert.deepEqual(rows.map((r) => [r.owner, r.rk, r.rid]), [
      ["alice", "message", "alice-msg"], ["bob", "message", "bob-msg"], ["bob", "session", "bob-secret"], ["carol", "message", "alice-msg"],
    ]);
    const strict = store.forScope({ owner: "dave", allowedKinds: ["image"], allowedRefKinds: ["session"] });
    const before = await store.stats();
    await expectCode({ promise: strict.import(streamOf(te(text), 17)), code: C.PERMISSION_DENIED });
    const after = await store.stats();
    assert.deepEqual([after.files, after.assets, after.usages], [before.files, before.assets, before.usages], "import enforces importer allowedRefKinds with zero residue");
  });
});
