// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { decodeBase64Strict, encodeBase64 } from "../src/archive.ts";
import {
  C, FIX, blobFilePath, collectStream, expectCode, exportText, makeTempDir, parseNdjson,
  reopenStore, sha256Hex, streamOf, withHarness,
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
