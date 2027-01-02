// SPDX-License-Identifier: MPL-2.0
/** Shared test fixtures and harness helpers for @roost/filestore tests (temp dirs only, always outside repo). */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeHostRuntime, createNodeSql, attachNodeFileBackend } from "@roost/host-node";
import { createFileStore } from "@roost/filestore";
import { FileStoreError, FILE_ERROR_CODES } from "@roost/sdk";

const te = (s) => new TextEncoder().encode(s);

export const FIX = {
  png: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
  jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 2, 3, 4, 5]),
  gif87: Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 1, 0, 1, 0, 0, 0]),
  gif89: Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0]),
  webp: Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]),
  riffNotWebp: Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20]),
  bmp: Uint8Array.from([0x42, 0x4d, 0x3a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  avif: Uint8Array.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0, 0x61, 0x76, 0x69, 0x66]),
  mp4: Uint8Array.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0, 0x69, 0x73, 0x6f, 0x6d]),
  pdf: te("%PDF-1.7\n%binary\n1 0 obj\n<<>>\nendobj\n"),
  zip: Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0, 8, 0, 1, 2, 3, 4, 0, 0]),
  zipEocd: Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  mp3Id3: Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  mp3Sync: Uint8Array.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  ogg: Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  text: te("hello roost file store — plain UTF-8 text payload\n"),
  html: te("<!DOCTYPE html><html><body>active</body></html>\n"),
  svg: te('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>\n'),
  bomHtml: te("﻿   <html><body>bom</body></html>"),
};

export const C = FILE_ERROR_CODES;

/**
 * Bounded waits for concurrency/lifecycle tests. Each limit is well below the
 * node:test 20s per-test timeout while leaving room for CPU contention under
 * coverage or parallel runs (pre-fix values were 3000/4000/2000ms).
 */
export const WAIT_LIMITS = {
  pollTimeoutMs: 8000,
  disposeTimeoutMs: 8000,
  streamReadTimeoutMs: 5000,
};

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `check` every 10ms; returns false once `timeoutMs` elapses (always bounded). */
export async function pollUntil(check, timeoutMs = WAIT_LIMITS.pollTimeoutMs) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) return false;
    await sleep(10);
  }
  return true;
}

export function makeTempDir(label = "roost-fs") {
  return mkdtempSync(join(tmpdir(), `${label}-`));
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function makeClock(start = 1_700_000_000_000) {
  let cur = start;
  return {
    get: () => cur,
    advance: (ms) => { cur += ms; return cur; },
    set: (ms) => { cur = ms; return cur; },
  };
}

export function withRawDb({ dir, dbFile = "filestore/files.sqlite" }, fn) {
  const rt = createNodeSql({ dataDir: dir });
  const db = rt.sql.open(dbFile);
  try { return fn(db); } finally { rt.closeAll(); }
}

export function harness(config = {}) {
  const dir = config.dir ?? makeTempDir(config.label);
  const runtime = createNodeHostRuntime({ dataDir: dir, busyTimeoutMs: config.busyTimeoutMs ?? 5000 });
  const clock = makeClock(config.startNow ?? 1_700_000_000_000);
  const base = config.realClock ? runtime.host : { ...runtime.host, now: clock.get };
  const host = config.plainHost ? base : attachNodeFileBackend(base);
  const storeOpts = { orphanMinAgeMs: 0, ...(config.storeOptions ?? {}), host };
  if (config.backend) storeOpts.backend = config.backend;
  const store = createFileStore(storeOpts);
  const cleanup = async () => {
    try { await store.dispose(); } catch { /* best-effort teardown */ }
    try { runtime.closeAll(); } catch { /* best-effort teardown */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  };
  return { dir, store, host, baseHost: base, runtime, clock, cleanup };
}

export async function withHarness(config, fn) {
  const h = harness(config);
  try { await fn(h); } finally { await h.cleanup(); }
}

export function reopenStore({ dir, storeOptions = {}, realClock = false, startNow }) {
  const runtime = createNodeHostRuntime({ dataDir: dir, busyTimeoutMs: storeOptions.busyTimeoutMs ?? 5000 });
  const clock = makeClock(startNow ?? 1_700_000_000_000);
  const base = realClock ? runtime.host : { ...runtime.host, now: clock.get };
  const host = attachNodeFileBackend(base);
  const store = createFileStore({ orphanMinAgeMs: 0, ...storeOptions, host });
  return { store, runtime, host, clock, close: async () => { await store.dispose().catch(() => undefined); runtime.closeAll(); } };
}

export function blobFilePath(dir, sha256) {
  return join(dir, "filestore", "blobs", sha256.slice(0, 2), sha256.slice(2, 4), sha256);
}

export function tmpDirPath(dir) {
  return join(dir, "filestore", "blobs", ".tmp");
}

export function tmpFiles(dir) {
  const p = tmpDirPath(dir);
  return existsSync(p) ? readdirSync(p).filter((n) => n.endsWith(".tmp")) : [];
}

export function listAllPaths(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    return e.isDirectory() && !e.isSymbolicLink() ? [full, ...listAllPaths(full)] : [full];
  });
}

export function sliceIntoChunks(bytes, size) {
  if (size <= 0 || bytes.byteLength === 0) return bytes.byteLength === 0 ? [] : [bytes];
  return Array.from({ length: Math.ceil(bytes.byteLength / size) }, (_, k) =>
    bytes.subarray(k * size, Math.min((k + 1) * size, bytes.byteLength)));
}

export function streamFromChunks(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

export function streamOf(bytes, chunkSize = 7) {
  return streamFromChunks(sliceIntoChunks(bytes, chunkSize));
}

export async function collectStream(stream) {
  const reader = stream.getReader();
  const parts = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

export async function expectCode({ promise, code }) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof FileStoreError, `expected FileStoreError, got ${Object.prototype.toString.call(err)}`);
    assert.equal(err.code, code);
    assert.equal(err.cause, undefined);
    return true;
  });
}

export function expectSyncCode({ run, code }) {
  assert.throws(run, (err) => {
    assert.ok(err instanceof FileStoreError, `expected FileStoreError, got ${Object.prototype.toString.call(err)}`);
    assert.equal(err.code, code);
    assert.equal(err.cause, undefined);
    return true;
  });
}

export async function exportText(store, options) {
  const bytes = await collectStream(await store.export(options));
  return new TextDecoder().decode(bytes);
}

export function parseNdjson(text) {
  return text.trimEnd().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

export function ndjsonBytes(records) {
  return te(`${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
}

/** Wraps a FileStoreBackend via lexical delegation so prototype methods and private fields keep working. */
export function wrapBackend(real, overrides = {}) {
  return {
    name: overrides.name ?? real.name,
    put: overrides.put ?? ((stream, options) => real.put(stream, options)),
    get: overrides.get ?? ((key, options) => real.get(key, options)),
    delete: overrides.delete ?? ((key) => real.delete(key)),
    stat: overrides.stat ?? ((key) => real.stat(key)),
    list: overrides.list ?? ((prefix) => real.list(prefix)),
    close: overrides.close ?? (typeof real.close === "function" ? () => real.close() : undefined),
  };
}
