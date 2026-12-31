// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BLOB_CODEC_RAW,
  BLOB_CODEC_ZSTD,
  BLOB_FORMAT_VERSION,
  BLOB_HEADER_BYTES,
  BLOB_MAGIC,
  CONTRACTS,
  encodeBlobHeader,
  FILE_ERROR_CODES,
  FileStoreError,
  isFileRef,
  KNOWN_KINDS,
  parseBlobHeader,
  validateManifest,
} from "../src/index.ts";

test("CONTRACTS.filesStore follows <domain>.<name>@<major> and KNOWN_KINDS are frozen", () => {
  assert.equal(CONTRACTS.filesStore, "files.store@1");
  assert.deepEqual([...KNOWN_KINDS], [
    "inbound-attachment", "image", "sticker", "audio", "document", "generated", "temp",
  ]);
  assert.equal(Object.isFrozen(KNOWN_KINDS), true);
  assert.throws(() => KNOWN_KINDS.push("other"), TypeError);
});

test("isFileRef accepts only fil_ plus 32 lowercase hex characters", () => {
  assert.equal(isFileRef(`fil_${"0".repeat(32)}`), true);
  assert.equal(isFileRef(`fil_${"abcdef0123456789".repeat(2)}`), true);
  const bad = [
    "", "fil_", `fil_${"a".repeat(31)}`, `fil_${"a".repeat(33)}`,
    `fil_${"A".repeat(32)}`, `FIL_${"a".repeat(32)}`, `fil_${"g".repeat(32)}`,
    `fil_${"a".repeat(31)}-`, "../fil_" + "a".repeat(32), `sha256-${"a".repeat(64)}`,
    undefined, null, 42, {}, ["fil_" + "a".repeat(32)], new String(`fil_${"a".repeat(32)}`),
  ];
  for (const value of bad) assert.equal(isFileRef(value), false);
});

test("FILE_ERROR_CODES exposes ten distinct ROOST-E-FILES-NNN codes", () => {
  const expected = {
    IO_ERROR: "ROOST-E-FILES-001",
    INVALID_INPUT: "ROOST-E-FILES-002",
    NOT_FOUND: "ROOST-E-FILES-003",
    INTEGRITY_ERROR: "ROOST-E-FILES-004",
    QUARANTINED: "ROOST-E-FILES-005",
    QUOTA_EXCEEDED: "ROOST-E-FILES-006",
    PERMISSION_DENIED: "ROOST-E-FILES-007",
    MIME_MISMATCH: "ROOST-E-FILES-008",
    ABORTED: "ROOST-E-FILES-009",
    STORE_CLOSED: "ROOST-E-FILES-010",
  };
  assert.deepEqual({ ...FILE_ERROR_CODES }, expected);
  assert.equal(new Set(Object.values(FILE_ERROR_CODES)).size, 10);
});

test("FileStoreError carries name, code and fixed message without cause", () => {
  const err = new FileStoreError(FILE_ERROR_CODES.QUARANTINED, "filestore: asset is quarantined");
  assert.equal(err instanceof Error, true);
  assert.equal(err instanceof FileStoreError, true);
  assert.equal(err.name, "FileStoreError");
  assert.equal(err.code, "ROOST-E-FILES-005");
  assert.equal(err.message, "filestore: asset is quarantined");
  assert.equal(err.cause, undefined);
});

test("blob header constants and encodeBlobHeader produce exact big-endian 10-byte layout", () => {
  assert.equal(BLOB_MAGIC, "ROFS");
  assert.equal(BLOB_FORMAT_VERSION, 1);
  assert.equal(BLOB_CODEC_RAW, 0);
  assert.equal(BLOB_CODEC_ZSTD, 1);
  assert.equal(BLOB_HEADER_BYTES, 10);
  const header = encodeBlobHeader();
  assert.deepEqual(Array.from(header), [0x52, 0x4f, 0x46, 0x53, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual(parseBlobHeader(header), { version: 1, codec: 0, flags: 0 });
});

test("parseBlobHeader fails closed (004) on short, bad magic, version, codec or flags", () => {
  const expectHeader004 = (header) => assert.throws(
    () => parseBlobHeader(header),
    (err) => err instanceof FileStoreError && err.code === FILE_ERROR_CODES.INTEGRITY_ERROR,
  );
  const mut = (index, value) => {
    const h = encodeBlobHeader();
    h[index] = value;
    return h;
  };
  expectHeader004(new Uint8Array(0));
  expectHeader004(new Uint8Array(9));
  expectHeader004(new Uint8Array(10));
  expectHeader004(mut(0, 0x58));
  expectHeader004(mut(3, 0x00));
  expectHeader004(mut(4, 2));
  expectHeader004(mut(4, 0));
  expectHeader004(mut(5, BLOB_CODEC_ZSTD));
  expectHeader004(mut(5, 2));
  expectHeader004(mut(9, 1));
  expectHeader004(mut(6, 0x80));
});

test("encodeBlobHeader rejects out-of-range codec or flags values", () => {
  assert.throws(() => encodeBlobHeader({ codec: -1 }), /invalid header codec/);
  assert.throws(() => encodeBlobHeader({ codec: 256 }), /invalid header codec/);
  assert.throws(() => encodeBlobHeader({ codec: 1.5 }), /invalid header codec/);
  assert.throws(() => encodeBlobHeader({ flags: -1 }), /invalid header flags/);
  assert.throws(() => encodeBlobHeader({ flags: 0x100000000 }), /invalid header flags/);
  assert.throws(() => encodeBlobHeader({ flags: 0.5 }), /invalid header flags/);
  assert.deepEqual(parseBlobHeader(encodeBlobHeader({ codec: 0, flags: 0 })), { version: 1, codec: 0, flags: 0 });
});

test("filestore manifest.json validates as a storage module providing files.store@1", () => {
  const root = join(import.meta.dirname, "..", "..", "..");
  const manifest = JSON.parse(readFileSync(join(root, "packages", "filestore", "manifest.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(root, "packages", "filestore", "package.json"), "utf8"));
  const result = validateManifest(manifest);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.equal(manifest.name, "filestore");
  assert.equal(manifest.kind, "storage");
  assert.deepEqual(manifest.provides, ["files.store@1"]);
  assert.deepEqual(manifest.platforms, ["node"]);
  assert.deepEqual(manifest.permissions, ["storage", "fs:data"]);
  assert.equal(pkg.license, "MPL-2.0");
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["@roost/kernel", "@roost/sdk"]);
  for (const value of Object.values(pkg.dependencies)) assert.equal(value, "workspace:*");
});
