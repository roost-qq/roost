// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachNodeFileBackend, createNodeFileBackend, createNodeHostRuntime } from "@roost/host-node";
import { createFileStore } from "@roost/filestore";
import { resolveScopeId } from "@roost/sdk";
import { sniffPrefix } from "../src/mime.ts";
import {
  C, FIX, blobFilePath, collectStream, expectCode, expectSyncCode, listAllPaths,
  makeTempDir, sha256Hex, streamFromChunks, streamOf, withHarness, withRawDb,
} from "./helpers.mjs";

const te = (s) => new TextEncoder().encode(s);

test("⑦ magic-byte sniffing identifies PNG/JPEG/GIF87a/GIF89a/WebP/BMP/AVIF/PDF/ZIP/MP3/OGG/MP4 without declared contentType", async () => {
  await withHarness({}, async ({ store }) => {
    const cases = [
      [FIX.png, "image/png"], [FIX.jpeg, "image/jpeg"], [FIX.gif87, "image/gif"], [FIX.gif89, "image/gif"],
      [FIX.webp, "image/webp"], [FIX.bmp, "image/bmp"], [FIX.avif, "image/avif"], [FIX.pdf, "application/pdf"],
      [FIX.zip, "application/zip"], [FIX.zipEocd, "application/zip"], [FIX.mp3Id3, "audio/mpeg"],
      [FIX.mp3Sync, "audio/mpeg"], [FIX.ogg, "audio/ogg"], [FIX.mp4, "video/mp4"],
    ];
    for (const [bytes, expectedMime] of cases) {
      const { ref } = await store.put({ kind: "document", bytes });
      const st = await store.stat(ref);
      assert.equal(st.contentType, expectedMime, `expected ${expectedMime} for ${bytes.subarray(0, 4)}`);
      assert.deepEqual((await store.getBytes(ref)).bytes, bytes);
    }
  });
});

test("⑦ RIFF without WEBP signature is not sniffed as WebP and JPEG beats MPEG frame sync", async () => {
  assert.equal(sniffPrefix(FIX.riffNotWebp).family, "unknown");
  assert.equal(sniffPrefix(FIX.jpeg).family, "jpeg");
  const gifOnlyOne = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]);
  assert.equal(sniffPrefix(gifOnlyOne).family, "gif");
  await withHarness({}, async ({ store }) => {
    const { ref } = await store.put({ kind: "audio", bytes: FIX.riffNotWebp });
    assert.equal((await store.stat(ref)).contentType, "application/octet-stream");
  });
});

test("⑦ declared binary MIME must match magic family; OpenXML/EPUB/audio aliases match their container family", async () => {
  await withHarness({}, async ({ store }) => {
    const okDocx = await store.put({ kind: "document", bytes: FIX.zip, contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
    assert.equal((await store.stat(okDocx.ref)).contentType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    await store.put({ kind: "document", bytes: FIX.zip, contentType: "application/epub+zip" });
    await store.put({ kind: "audio", bytes: FIX.mp4, contentType: "audio/mp4" });
    await store.put({ kind: "audio", bytes: FIX.mp3Id3, contentType: "audio/mp3" });
    const mismatches = [
      { bytes: FIX.jpeg, contentType: "image/png" },
      { bytes: FIX.png, contentType: "image/jpeg" },
      { bytes: FIX.pdf, contentType: "image/png" },
      { bytes: FIX.gif87, contentType: "image/webp" },
      { bytes: FIX.mp4, contentType: "image/avif" },
      { bytes: FIX.avif, contentType: "video/mp4" },
      { bytes: FIX.zip, contentType: "application/pdf" },
      { bytes: FIX.text, contentType: "image/png" },
    ];
    for (const m of mismatches) {
      await expectCode({ promise: store.put({ kind: "image", bytes: m.bytes, contentType: m.contentType }), code: C.MIME_MISMATCH });
    }
  });
});

test("⑦ text/* and application/json reject NUL bytes and binary signatures even without NUL", async () => {
  await withHarness({}, async ({ store }) => {
    const jsonOk = await store.put({ kind: "document", bytes: te('{"hello":"世界"}'), contentType: "application/json" });
    assert.equal((await store.stat(jsonOk.ref)).contentType, "application/json");
    const nulText = Uint8Array.from([0x68, 0x69, 0x00, 0x61, 0x62]);
    await expectCode({ promise: store.put({ kind: "document", bytes: nulText, contentType: "text/plain" }), code: C.MIME_MISMATCH });
    const gifNoNul = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2, 3, 4]);
    assert.equal(gifNoNul.includes(0), false);
    await expectCode({ promise: store.put({ kind: "document", bytes: gifNoNul, contentType: "text/plain" }), code: C.MIME_MISMATCH });
    await expectCode({ promise: store.put({ kind: "document", bytes: FIX.png, contentType: "application/json" }), code: C.MIME_MISMATCH });
  });
});

test("⑦ HTML/SVG markup and active MIME are rejected by default (008) including BOM/XML prolog and image disguise", async () => {
  await withHarness({}, async ({ store }) => {
    const activeInputs = [
      { bytes: FIX.html }, { bytes: FIX.svg }, { bytes: FIX.bomHtml },
      { bytes: FIX.html, contentType: "image/png" }, { bytes: FIX.svg, contentType: "image/png" },
      { bytes: FIX.html, contentType: "text/plain" }, { bytes: FIX.text, contentType: "text/html" },
      { bytes: FIX.text, contentType: "image/svg+xml" }, { bytes: FIX.png, contentType: "image/svg+xml" },
    ];
    for (const item of activeInputs) {
      await expectCode({ promise: store.put({ kind: "image", bytes: item.bytes, contentType: item.contentType }), code: C.MIME_MISMATCH });
    }
    assert.equal((await store.stats()).assets, 0);
  });
});

test("⑦ allowActiveContent: true allows matched/undeclared HTML+SVG but never disguised as image/text or binary", async () => {
  await withHarness({ storeOptions: { allowActiveContent: true } }, async ({ store }) => {
    const a = await store.put({ kind: "document", bytes: FIX.html });
    assert.equal((await store.stat(a.ref)).contentType, "text/html");
    const b = await store.put({ kind: "document", bytes: FIX.svg, contentType: "image/svg+xml" });
    assert.equal((await store.stat(b.ref)).contentType, "image/svg+xml");
    const denied = [
      { bytes: FIX.html, contentType: "image/png" },
      { bytes: FIX.html, contentType: "text/plain" },
      { bytes: FIX.html, contentType: "image/svg+xml" },
      { bytes: FIX.svg, contentType: "image/png" },
      { bytes: FIX.png, contentType: "text/html" },
      { bytes: FIX.png, contentType: "image/svg+xml" },
    ];
    for (const item of denied) {
      await expectCode({ promise: store.put({ kind: "document", bytes: item.bytes, contentType: item.contentType }), code: C.MIME_MISMATCH });
    }
  });
});

test("⑦ 1-byte trickle stream with non-ASCII/binary prefix replays losslessly without dropping bytes", async () => {
  await withHarness({}, async ({ store }) => {
    const bytes = new Uint8Array(FIX.jpeg.byteLength + 100);
    bytes.set(FIX.jpeg, 0);
    for (let i = FIX.jpeg.byteLength; i < bytes.byteLength; i += 1) bytes[i] = i & 0xff;
    const { ref } = await store.put({ kind: "image", stream: streamOf(bytes, 1) });
    const got = await collectStream((await store.get(ref)).stream);
    assert.equal(sha256Hex(got), sha256Hex(bytes));
    assert.equal((await store.stat(ref)).contentType, "image/jpeg");
  });
});

test("contentType must be bare lowercase type/subtype (rejects uppercase, parameters, spaces, >128) with 002", async () => {
  await withHarness({}, async ({ store }) => {
    const bad = ["image/PNG", "IMAGE/png", " image/png", "image/png ", "image/png; charset=utf-8", "image", "image/", "/png", `image/${"a".repeat(130)}`];
    for (const contentType of bad) {
      await expectCode({ promise: store.put({ kind: "image", bytes: FIX.png, contentType }), code: C.INVALID_INPUT });
    }
  });
});

test("⑥ filename traversal, separators, hidden/dot, device names, controls, >255 and non-strings are 002 and filename never touches disk paths", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const bad = [
      "../secret.png", "..\\secret.png", "a/b.png", "a\\b.png", "foo..bar.png", ".hidden", "a.", "a ", "C:x.png", "Z:\\x",
      "CON", "con.png", "COM1.txt", "lpt9.dat", "PRN", "AUX", "NUL", "", "a\x00b.png", "a\nb.png", "a".repeat(256), 123, null, {},
    ];
    for (const filename of bad) {
      await expectCode({ promise: store.put({ kind: "image", bytes: FIX.png, filename }), code: C.INVALID_INPUT });
    }
    const displayName = "机密报告 (2027) — final [v2].pdf";
    const { ref } = await store.put({ kind: "document", bytes: FIX.pdf, filename: displayName });
    assert.equal((await store.stat(ref)).filename, displayName);
    assert.equal((await store.getBytes(ref)).filename, displayName);
    assert.equal((await store.get(ref)).filename, displayName);
    const pathsText = listAllPaths(dir).join("\n");
    assert.equal(pathsText.includes(displayName), false);
    assert.equal(pathsText.includes("机密"), false);
    assert.equal((await store.stat(ref)).sha256, sha256Hex(FIX.pdf));
  });
});

test("⑥ dbFile rejects traversal, absolute, dot/empty segments, backslash escapes, ADS/drive colons and control chars with 002", async () => {
  const dir = makeTempDir("roost-fs-dbfile");
  const rt = createNodeHostRuntime({ dataDir: dir });
  const host = attachNodeFileBackend(rt.host);
  try {
    const bad = [
      "../escape.sqlite", "a/../../escape.sqlite", "/abs/escape.sqlite", "C:\\abs\\escape.sqlite", "C:escape.sqlite",
      "./local.sqlite", "dir//x.sqlite", "dir/./x.sqlite", "dir\\..\\x.sqlite", "db.sqlite:ads", "a:b/db.sqlite",
      "a\x00b.sqlite", "", 123,
    ];
    for (const dbFile of bad) {
      expectSyncCode({ run: () => createFileStore({ host, dbFile }), code: C.INVALID_INPUT });
    }
    assert.equal(existsSync(join(dir, "escape.sqlite")), false);
    const custom = createFileStore({ host, dbFile: "custom/nested/meta.db" });
    await custom.put({ kind: "temp", bytes: FIX.text });
    assert.equal(existsSync(join(dir, "custom", "nested", "meta.db")), true);
    await custom.dispose();
  } finally {
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑥ FileRef and scopeId input validation: malformed refs/scopeIds return 002 (and scp2_ integrity checked)", async () => {
  await withHarness({}, async ({ store }) => {
    const badRefs = ["../etc/passwd", `fil_${"a".repeat(31)}`, `fil_${"A".repeat(32)}`, "fil_' OR '1'='1", "", 42, null];
    for (const ref of badRefs) {
      await expectCode({ promise: store.get(ref), code: C.INVALID_INPUT });
      await expectCode({ promise: store.stat(ref), code: C.INVALID_INPUT });
      await expectCode({ promise: store.getBytes(ref), code: C.INVALID_INPUT });
      await expectCode({ promise: store.verify({ ref }), code: C.INVALID_INPUT });
      await expectCode({ promise: store.retain({ ref, refKind: "message", refId: "1" }), code: C.INVALID_INPUT });
      await expectCode({ promise: store.release({ ref, refKind: "message", refId: "1" }), code: C.INVALID_INPUT });
    }
    const badScopes = ["", "scp2_@@@", "scp2_invalid%%%", "a\nb", "\x00scope", "x".repeat(201), 123];
    for (const scopeId of badScopes) {
      await expectCode({ promise: store.put({ kind: "image", bytes: FIX.png, scopeId }), code: C.INVALID_INPUT });
    }
    const plainScope = "scope:plain_1";
    const { ref } = await store.put({ kind: "image", bytes: FIX.png, scopeId: plainScope });
    assert.equal(isFileRefLike(ref), true);
  });
});

function isFileRefLike(ref) {
  return /^fil_[0-9a-f]{32}$/.test(ref);
}

test("⑥ scopeId structured scp2_ and plain ids persist in scope_id and deterministic created_by JSON", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const scp = resolveScopeId({ platform: "qq-official", botAccount: "bot-1", container: { kind: "group", id: "g1" } });
    assert.equal(typeof scp, "string");
    assert.ok(scp.startsWith("scp2_"));
    const { ref } = await store.put({ kind: "image", bytes: FIX.png, scopeId: scp });
    const row = withRawDb({ dir }, (db) => db.get("SELECT scope_id AS sid, created_by AS cb FROM filestore_asset WHERE id = ?", [ref]));
    assert.equal(row.sid, scp);
    assert.deepEqual(JSON.parse(row.cb), { owner: "runtime", scopeId: scp });
  });
});

test("⑩ put reserved fields and list.meta are explicitly rejected with 002 (raw/false allowed)", async () => {
  await withHarness({}, async ({ store }) => {
    const { ref } = await store.put({ kind: "image", bytes: FIX.png, codec: "raw", encrypt: false });
    assert.equal(typeof ref, "string");
    const badPuts = [
      { codec: "zstd" }, { codec: "gzip" }, { codec: 0 }, { encrypt: true }, { encrypt: "false" }, { encrypt: 0 },
      { versionOf: ref }, { versionOf: "any-string" }, { versionOf: null },
    ];
    for (const extra of badPuts) {
      await expectCode({ promise: store.put({ kind: "image", bytes: FIX.jpeg, ...extra }), code: C.INVALID_INPUT });
    }
    await expectCode({ promise: store.list({ meta: {} }), code: C.INVALID_INPUT });
    await expectCode({ promise: store.list({ meta: { tag: "x" } }), code: C.INVALID_INPUT });
    await expectCode({ promise: store.list({ unknownField: 1 }), code: C.INVALID_INPUT });
    await expectCode({ promise: store.put({ kind: "image" }), code: C.INVALID_INPUT });
    await expectCode({ promise: store.put({ kind: "image", bytes: FIX.png, stream: streamOf(FIX.png) }), code: C.INVALID_INPUT });
    await expectCode({ promise: store.put({ kind: "image", bytes: "not-bytes" }), code: C.INVALID_INPUT });
  });
});

test("⑩ config unknown keys, bad types/ranges and backendKind without instance fail 002 before opening DB", async () => {
  const dir = makeTempDir("roost-fs-cfg");
  const rt = createNodeHostRuntime({ dataDir: dir });
  const host = rt.host;
  try {
    const badConfigs = [
      { unknownConfigKey: true }, { codec: "raw" },
      { busyTimeoutMs: -1 }, { busyTimeoutMs: 1.5 }, { busyTimeoutMs: 60_001 }, { busyTimeoutMs: NaN }, { busyTimeoutMs: "100" }, { busyTimeoutMs: null },
      { maxMetaBytes: -1 }, { maxMetaBytes: 4_194_305 }, { orphanMinAgeMs: -1 }, { orphanMinAgeMs: 1.5 },
      { owner: "" }, { owner: "-bad" }, { owner: "a b" }, { owner: "a".repeat(129) },
      { allowedKinds: "image" }, { allowedKinds: ["UPPER"] }, { allowedKinds: ["bad_kind"] }, { allowedKinds: [1] },
      { allowedRefKinds: ["BadKind"] }, { allowedRefKinds: ["ok-kind", 5] },
      { unknownKindPolicy: "keep" }, { allowActiveContent: "yes" }, { allowQuarantine: 1 }, { allowSweep: "no" },
      { defaultKindPolicy: { ttl: 1 } }, { defaultKindPolicy: { retentionPolicy: () => true } }, { defaultKindPolicy: { retentionPolicy: null } },
      { defaultKindPolicy: { maxFileBytes: 0 } }, { defaultKindPolicy: { ttlMs: -1 } }, { defaultKindPolicy: { maxBytes: 1.5 } },
      { kinds: { image: { maxEntries: -1 } } }, { kinds: { "UPPER": { ttlMs: 1 } } },
      { kinds: JSON.parse('{"__proto__": {"ttlMs": 1}}') }, { kinds: { image: null } },
      { scopeId: "scp2_broken~" },
      { backendKind: "s3" }, { backendKind: "memory" }, { backendKind: "" },
      { backend: { name: "partial" } }, { host: { sql: {} } },
    ];
    for (const cfg of badConfigs) {
      expectSyncCode({ run: () => createFileStore({ host, ...cfg }), code: C.INVALID_INPUT });
    }
    assert.equal(existsSync(join(dir, "filestore", "files.sqlite")), false, "invalid config never opens or creates SQLite file");
  } finally {
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑩ boundary config values accepted (busyTimeoutMs 0 and 60000, maxMetaBytes 0, owner max length) and functional", async () => {
  const dir = makeTempDir("roost-fs-cfgok");
  const rt = createNodeHostRuntime({ dataDir: dir });
  const host = attachNodeFileBackend(rt.host);
  try {
    const s0 = createFileStore({ host, busyTimeoutMs: 0, maxMetaBytes: 0, orphanMinAgeMs: 0 });
    await s0.put({ kind: "temp", bytes: FIX.text });
    await expectCode({ promise: s0.put({ kind: "temp", bytes: FIX.text, meta: {} }), code: C.INVALID_INPUT });
    await s0.dispose();
    const sMax = createFileStore({ host, busyTimeoutMs: 60_000, owner: "o".repeat(128), scopeId: "plain-scope-1" });
    const ok = await sMax.put({ kind: "temp", bytes: FIX.png });
    assert.equal((await sMax.getBytes(ok.ref)).size, FIX.png.byteLength);
    await sMax.dispose();
  } finally {
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑩ kind name regex, prototype keys and custom kinds: constructor allowed, __proto__/bad names rejected, no pollution", async () => {
  await withHarness({}, async ({ store }) => {
    for (const kind of ["__proto__", "UPPER", "9lead", "has space", "a/b", "a_b", "a:b", "a".repeat(65), "", 123, null]) {
      await expectCode({ promise: store.put({ kind, bytes: FIX.text }), code: C.INVALID_INPUT });
    }
    const c = await store.put({ kind: "constructor", bytes: FIX.text });
    assert.equal((await store.stat(c.ref)).kind, "constructor");
    const meta = JSON.parse('{"__proto__": {"polluted": "yes"}, "safe": 1}');
    const m = await store.put({ kind: "image", bytes: FIX.png, meta });
    assert.equal((await store.stat(m.ref)).meta.safe, 1);
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
    assert.equal(Object.hasOwn({}, "polluted"), false);
  });
});

test("meta validation: preserves key order and _v verbatim, rejects cycles/NaN/Infinity/undefined/functions/class/date/arrays", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const meta = { z: 1, _v: 42, a: { list: [1, null, true, "中文"], obj: { k: "v" } }, m: "last" };
    const { ref } = await store.put({ kind: "document", bytes: FIX.pdf, meta });
    const st = await store.stat(ref);
    assert.deepEqual(Object.keys(st.meta), ["z", "_v", "a", "m"]);
    assert.deepEqual(st.meta, meta);
    const rawJson = withRawDb({ dir }, (db) => db.get("SELECT meta FROM filestore_asset WHERE id = ?", [ref]).meta);
    assert.equal(JSON.stringify(JSON.parse(rawJson)), rawJson);

    const circular = { a: 1 };
    circular.self = circular;
    const badMeta = [
      circular, { a: NaN }, { a: Infinity }, { a: -Infinity }, { a: undefined }, { a: () => 1 },
      { a: new Date() }, { a: new Map() }, { a: [undefined] }, { a: [NaN] }, [], null, "string-meta", 123,
    ];
    for (const bad of badMeta) {
      await expectCode({ promise: store.put({ kind: "document", bytes: FIX.pdf, meta: bad }), code: C.INVALID_INPUT });
    }
  });
});

test("meta UTF-8 byte cap uses bytes (not char count) and error messages never leak meta or secret input strings", async () => {
  await withHarness({ storeOptions: { maxMetaBytes: 16 } }, async ({ store }) => {
    const ok = await store.put({ kind: "temp", bytes: FIX.text, meta: { text: "中" } });
    assert.equal((await store.stat(ok.ref)).meta.text, "中");
    await assert.rejects(store.put({ kind: "temp", bytes: FIX.text, meta: { text: "中中SECRET" } }), (err) => {
      assert.equal(err.code, C.INVALID_INPUT);
      assert.equal(err.message.includes("SECRET"), false);
      assert.equal(err.cause, undefined);
      return true;
    });
    await assert.rejects(store.put({ kind: "temp", bytes: FIX.text, filename: "SECRET-NAME/x" }), (err) => {
      assert.equal(err.message.includes("SECRET-NAME"), false);
      return true;
    });
    await assert.rejects(store.get("fil_SECRET-REF-INVALID"), (err) => {
      assert.equal(err.message.includes("SECRET-REF"), false);
      return true;
    });
    await assert.rejects(store.retain({ ref: ok.ref, refKind: "bad kind", refId: "SECRET-REFID\n" }), (err) => {
      assert.equal(err.message.includes("SECRET-REFID"), false);
      return true;
    });
  });
});

test("unknown config field with unsafe punctuation name is redacted in 002 error message", async () => {
  const dir = makeTempDir("roost-fs-keyredact");
  const rt = createNodeHostRuntime({ dataDir: dir });
  try {
    expectSyncCode({ run: () => createFileStore({ host: rt.host, "SECRET-KEY-NAME!": 1 }), code: C.INVALID_INPUT });
    try {
      createFileStore({ host: rt.host, "SECRET-KEY-NAME!": 1 });
    } catch (err) {
      assert.equal(err.message.includes("SECRET-KEY"), false);
      assert.equal(err.message.includes("(unsafe name)"), true);
    }
    try {
      createFileStore({ host: rt.host, cleanUnknownKey: 1 });
    } catch (err) {
      assert.equal(err.message.includes("cleanUnknownKey"), true);
    }
  } finally {
    rt.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑥ host.sql escape still holds and backend symlink/junction targets are rejected without touching link target", async () => {
  await withHarness({}, async ({ dir, runtime }) => {
    assert.throws(() => runtime.host.sql.open("../escape.db"), /path escapes data directory/);
    const outsideDir = join(dir, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    const outside = join(outsideDir, "outside-secret.bin");
    writeFileSync(outside, "outside-data");
    const sha = "a".repeat(64);
    const b = createNodeFileBackend({ dataDir: dir });
    const junctionAt = join(dir, "filestore", "blobs", "aa");
    mkdirSync(join(dir, "filestore", "blobs"), { recursive: true });
    try {
      symlinkSync(outsideDir, junctionAt, "junction");
      await expectCode({ promise: b.get(sha), code: C.INVALID_INPUT });
      await expectCode({ promise: b.stat(sha), code: C.INVALID_INPUT });
      await expectCode({ promise: b.delete(sha), code: C.INVALID_INPUT });
      assert.equal(readFileSync(outside, "utf8"), "outside-data");
      assert.equal(lstatSync(junctionAt).isSymbolicLink(), true);
      return;
    } catch (e) {
      if (e.code !== "EPERM" && e.code !== "EACCES") throw e;
    }
    const shardDir = join(dir, "filestore", "blobs", "bb", "bb");
    mkdirSync(shardDir, { recursive: true });
    symlinkSync(outside, join(shardDir, sha), "file");
    await expectCode({ promise: b.get(sha), code: C.INVALID_INPUT });
    assert.equal(readFileSync(outside, "utf8"), "outside-data");
  });
});

test("⑩ backendKind non-file rejected 002 only when custom backend instance is absent (custom instance wins)", async () => {
  await withHarness({}, async ({ host }) => {
    const real = host.createFileBackend();
    const custom = createFileStore({ host, backendKind: "s3", backend: real, orphanMinAgeMs: 0 });
    const { ref } = await custom.put({ kind: "image", bytes: FIX.png });
    assert.equal((await custom.getBytes(ref)).size, FIX.png.byteLength);
    await custom.dispose();
  });
});
