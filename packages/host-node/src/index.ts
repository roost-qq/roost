// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/host-node — Host API implementation for the Node shell (host-node).
 * This is the only package that imports node:* filesystem/crypto/os/sqlite primitives directly.
 * Also hosts the default `file` implementation of `FileStoreBackend` (`createNodeFileBackend`)
 * so `@roost/filestore` stays free of direct `node:*` imports (L1).
 */
import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { FileHandle } from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import {
  BLOB_HEADER_BYTES,
  encodeBlobHeader,
  FileStoreError,
  FILE_ERROR_CODES,
  parseBlobHeader,
} from "@roost/sdk";
import type {
  BackendGetOptions,
  BackendGetResult,
  BackendPutOptions,
  BackendPutResult,
  BackendStat,
  FileStoreBackend,
  FileStoreBackendProvider,
  HostApi,
} from "@roost/sdk";
import { resolveDataPath } from "./paths.js";

export { resolveDataPath } from "./paths.js";
export { createNodeSql, type NodeSqlOptions, type NodeSqlRuntime } from "./sql.js";
export {
  createNodeHost,
  createNodeHostRuntime,
  type NodeHost,
  type NodeHostOptions,
  type NodeHostRuntime,
} from "./runtime.js";
export { hostNodeModule, type HostNodeModuleConfig } from "./module.js";
export type { HostDatabase, HostFs, HostPlatform, HostSql } from "@roost/sdk";

export interface NodeFileBackendOptions {
  dataDir: string;
  /** Sub-directory below dataDir for `blobs/`; default `"filestore"`. */
  subDir?: string;
}

const KEY_RE = /^[0-9a-f]{64}$/;
const LIST_PREFIX_RE = /^[0-9a-f]{0,4}$/;
const SHARD_DIR_RE = /^[0-9a-f]{2}$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const READ_CHUNK_BYTES = 64 * 1024;
const CANCEL_TIMEOUT_MS = 200;
const LINK_FALLBACK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EINVAL"]);

type ShaKey = string;
type LinkPair = { tmpPath: string; finalPath: string };

function invalid(message: string): FileStoreError {
  return new FileStoreError(FILE_ERROR_CODES.INVALID_INPUT, message);
}
function integrity(message: string): FileStoreError {
  return new FileStoreError(FILE_ERROR_CODES.INTEGRITY_ERROR, message);
}
function toBackendError(error: unknown): FileStoreError {
  if (error instanceof FileStoreError) return error;
  return new FileStoreError(FILE_ERROR_CODES.IO_ERROR, "filestore: blob backend storage I/O failed");
}
const isObjectLike = (v: unknown): boolean => typeof v === "object" && v !== null;
const isNonEmptyString = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0;
const isPosSafeInt = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isNonNegSafeInt = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isErrno = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException | undefined)?.code === code;
const isShaKey = (k: unknown): k is ShaKey => typeof k === "string" && KEY_RE.test(k);
const isCleanSegment = (s: string): boolean => s !== "" && s !== "." && s !== "..";

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new FileStoreError(FILE_ERROR_CODES.ABORTED, "filestore: operation aborted");
}
function assertPlainStream(stream: unknown): asserts stream is ReadableStream<Uint8Array> {
  const ok = isObjectLike(stream) && typeof (stream as ReadableStream<Uint8Array>).getReader === "function";
  if (!ok) throw invalid("filestore: backend put expects a ReadableStream");
}
function validateBackendPutOptions(options: BackendPutOptions): void {
  const badMax = options.maxBytes !== undefined && !isPosSafeInt(options.maxBytes);
  if (badMax) throw invalid("filestore: backend maxBytes must be a positive safe integer");
  const badSha = options.expectedSha256 !== undefined && !KEY_RE.test(options.expectedSha256);
  if (badSha) throw invalid("filestore: expectedSha256 must be a lowercase hex sha256");
}
function keyParts(key: unknown): [string, string, string] {
  if (!isShaKey(key)) throw invalid("filestore: backend key must be a 64-char lowercase hex sha256");
  return [key.slice(0, 2), key.slice(2, 4), key];
}
function assertListPrefix(prefix: unknown): asserts prefix is string {
  const ok = typeof prefix === "string" && LIST_PREFIX_RE.test(prefix);
  if (!ok) throw invalid("filestore: backend list prefix must be 0-4 lowercase hex chars");
}
const isSafeSubDir = (s: unknown): s is string =>
  isNonEmptyString(s) && !isAbsolute(s as string) && !(s as string).includes(":") && !CONTROL_RE.test(s as string) && (s as string).split(/[\\/]+/).every(isCleanSegment);
function resolveBlobsDir(options: NodeFileBackendOptions): string {
  const opts = (options ?? {}) as NodeFileBackendOptions;
  if (!isNonEmptyString(opts.dataDir)) throw invalid("filestore: file backend dataDir must be a non-empty string");
  const subDir = opts.subDir ?? "filestore";
  if (!isSafeSubDir(subDir)) throw invalid("filestore: file backend subDir must be a safe relative directory");
  try { return resolveDataPath(opts.dataDir, join(subDir, "blobs")); } catch { throw invalid("filestore: file backend path escapes dataDir"); }
}
const pathForParts = (blobsDir: string, parts: readonly [string, string, string]): string => join(blobsDir, parts[0], parts[1], parts[2]);

async function lstatIfExists(target: string): Promise<Stats | undefined> {
  try { return await fs.lstat(target); } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    throw error;
  }
}
const isRealDir = (st: Stats | undefined): boolean => st !== undefined && st.isDirectory() && !st.isSymbolicLink();
const isUnsafeFileStat = (st: Stats | undefined): boolean => st !== undefined && (st.isSymbolicLink() || !st.isFile());
function assertRealDir(st: Stats | undefined): void {
  if (!isRealDir(st)) throw invalid("filestore: blob path is not a regular directory (or is a link)");
}
async function assertSafeFileTarget(target: string): Promise<Stats | undefined> {
  const st = await lstatIfExists(target);
  if (isUnsafeFileStat(st)) throw invalid("filestore: blob target is a symlink or not a regular file");
  return st;
}
async function ensureBaseDir(input: { dir: string; create: boolean }): Promise<boolean> {
  const st = await lstatIfExists(input.dir);
  if (st !== undefined) { assertRealDir(st); return true; }
  if (!input.create) return false;
  await fs.mkdir(input.dir, { recursive: true, mode: 0o700 });
  assertRealDir(await lstatIfExists(input.dir));
  return true;
}
async function ensureSegmentDir(input: { dir: string; create: boolean }): Promise<boolean> {
  const st = await lstatIfExists(input.dir);
  if (st !== undefined) { assertRealDir(st); return true; }
  if (!input.create) return false;
  await fs.mkdir(input.dir, { mode: 0o700 }).catch((error: unknown) => { if (!isErrno(error, "EEXIST")) throw error; });
  assertRealDir(await lstatIfExists(input.dir));
  return true;
}
async function safeDirectory(input: { blobsDir: string; segments: readonly string[]; create: boolean }): Promise<boolean> {
  if (!(await ensureBaseDir({ dir: input.blobsDir, create: input.create }))) return false;
  let current = input.blobsDir;
  for (const segment of input.segments) {
    current = join(current, segment);
    if (!(await ensureSegmentDir({ dir: current, create: input.create }))) return false;
  }
  return true;
}

async function writeAll(fh: FileHandle, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await fh.write(data, offset, data.byteLength - offset, null);
    if (bytesWritten <= 0) throw integrity("filestore: short write to blob staging file");
    offset += bytesWritten;
  }
}
async function readExact(input: { fh: FileHandle; buffer: Uint8Array }): Promise<number> {
  let total = 0;
  while (total < input.buffer.byteLength) {
    const { bytesRead } = await input.fh.read(input.buffer, total, input.buffer.byteLength - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total;
}
async function safeCloseHandle(fh: FileHandle): Promise<void> {
  await fh.close().catch(() => undefined);
}
async function cancelReaderBounded(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, CANCEL_TIMEOUT_MS); });
    await Promise.race([Promise.resolve(reader.cancel()).then(() => undefined, () => undefined), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try { reader.releaseLock(); } catch { /* already released */ }
}
async function readWithSignal(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
  throwIfAborted(signal);
  if (!signal) return reader.read();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(new FileStoreError(FILE_ERROR_CODES.ABORTED, "filestore: operation aborted"));
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { const res = await Promise.race([reader.read(), aborted]); throwIfAborted(signal); return res; }
  finally { signal.removeEventListener("abort", onAbort); }
}
const toBytes = (chunk: unknown): Uint8Array => {
  if (!(chunk instanceof Uint8Array)) throw invalid("filestore: stream chunks must be Uint8Array instances");
  return chunk;
};

interface LinkAttempt { outcome: "linked" | "exists" | "fallback" }
const linkErrorKind = (error: unknown): LinkAttempt["outcome"] | "rethrow" => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EEXIST") return "exists";
  const fallback = code !== undefined && LINK_FALLBACK_CODES.has(code);
  if (fallback) return "fallback";
  return "rethrow";
};
async function tryHardLink(input: LinkPair): Promise<LinkAttempt["outcome"]> {
  try { await fs.link(input.tmpPath, input.finalPath); return "linked"; }
  catch (error) {
    const kind = linkErrorKind(error);
    if (kind === "rethrow") throw error;
    return kind;
  }
}
async function tryCopyExclusive(input: LinkPair): Promise<boolean> {
  try { await fs.copyFile(input.tmpPath, input.finalPath, constants.COPYFILE_EXCL); return false; }
  catch (error) { if (isErrno(error, "EEXIST")) return true; throw error; }
}
async function commitExclusive(input: LinkPair): Promise<boolean> {
  const linked = await tryHardLink(input);
  if (linked === "exists") return true;
  if (linked === "linked") return false;
  return tryCopyExclusive(input);
}

interface PumpTempInput {
  reader: ReadableStreamDefaultReader<Uint8Array>; fh: FileHandle; hash: ReturnType<typeof createHash>; maxBytes?: number; signal?: AbortSignal;
}
function nextPayloadSize(input: { current: number; added: number; maxBytes?: number }): number {
  const next = input.current + input.added;
  const over = input.maxBytes !== undefined && next > input.maxBytes;
  if (over) throw new FileStoreError(FILE_ERROR_CODES.QUOTA_EXCEEDED, "filestore: file exceeds maxFileBytes limit");
  return next;
}
async function pumpTempChunks(input: PumpTempInput): Promise<number> {
  let size = 0;
  for (;;) {
    throwIfAborted(input.signal);
    const { done, value } = await readWithSignal(input.reader, input.signal);
    if (done) return size;
    const chunk = toBytes(value);
    size = nextPayloadSize({ current: size, added: chunk.byteLength, maxBytes: input.maxBytes });
    input.hash.update(chunk);
    await writeAll(input.fh, chunk);
  }
}

interface CommitStagedInput { blobsDir: string; tmpPath: string; sha256: string; size: number; options: BackendPutOptions }
const isShaMismatch = (expected: string | undefined, actual: string): boolean => expected !== undefined && expected !== actual;
const isAcceptRejected = (sha256: string, accept?: (sha: string) => boolean): boolean => accept !== undefined && !accept(sha256);
const hasSizeConflict = (st: Stats | undefined, storedSize: number): boolean => st !== undefined && st.size !== storedSize;
async function assertBlobPresentSize(input: { finalPath: string; storedSize: number }): Promise<void> {
  const st = await assertSafeFileTarget(input.finalPath);
  const bad = st === undefined || st.size !== input.storedSize;
  if (bad) throw integrity("filestore: placed blob failed post-write size verification");
}
async function verifyExistingTarget(input: { finalPath: string; storedSize: number }): Promise<void> {
  await assertBlobPresentSize(input);
}
async function placeBlobExclusive(input: { tmpPath: string; finalPath: string; storedSize: number }): Promise<boolean> {
  const existing = await assertSafeFileTarget(input.finalPath);
  if (hasSizeConflict(existing, input.storedSize)) throw integrity("filestore: existing blob size conflicts with content hash");
  const deduped = existing !== undefined ? true : await commitExclusive({ tmpPath: input.tmpPath, finalPath: input.finalPath });
  await verifyExistingTarget({ finalPath: input.finalPath, storedSize: input.storedSize });
  return deduped;
}
async function commitStagedBlob(input: CommitStagedInput): Promise<BackendPutResult> {
  const { sha256, size, options } = input;
  if (isShaMismatch(options.expectedSha256, sha256)) throw integrity("filestore: payload sha256 does not match expectedSha256");
  const base = { key: sha256, size, storedSize: size + BLOB_HEADER_BYTES };
  if (isAcceptRejected(sha256, options.accept)) return { ...base, deduped: false, committed: false };
  const parts = keyParts(sha256);
  await safeDirectory({ blobsDir: input.blobsDir, segments: [parts[0], parts[1]], create: true });
  const finalPath = pathForParts(input.blobsDir, parts);
  const deduped = await placeBlobExclusive({ tmpPath: input.tmpPath, finalPath, storedSize: base.storedSize });
  return { ...base, deduped, committed: true };
}

interface WriteCommitInput { blobsDir: string; tmpPath: string; stream: ReadableStream<Uint8Array>; maxBytes?: number; options: BackendPutOptions }
async function writeTempAndCommitBlob(input: WriteCommitInput): Promise<BackendPutResult> {
  const reader = input.stream.getReader();
  const fh = await fs.open(input.tmpPath, "wx", 0o600);
  try {
    await writeAll(fh, encodeBlobHeader());
    const hash = createHash("sha256");
    const size = await pumpTempChunks({ reader, fh, hash, maxBytes: input.maxBytes, signal: input.options.signal });
    throwIfAborted(input.options.signal);
    await fh.sync();
    await fh.close();
    return await commitStagedBlob({ blobsDir: input.blobsDir, tmpPath: input.tmpPath, sha256: hash.digest("hex"), size, options: input.options });
  } catch (error) {
    throw toBackendError(error);
  } finally {
    await safeCloseHandle(fh);
    await cancelReaderBounded(reader);
    releaseReader(reader);
    await fs.rm(input.tmpPath, { force: true }).catch(() => undefined);
  }
}

async function readVerifiedHeaderSize(input: { fh: FileHandle; fileSize: number }): Promise<number> {
  const fst = await input.fh.stat();
  const bad = !fst.isFile() || fst.size < BLOB_HEADER_BYTES || fst.size !== input.fileSize;
  if (bad) throw integrity("filestore: blob file is invalid or not regular");
  const header = new Uint8Array(BLOB_HEADER_BYTES);
  if ((await readExact({ fh: input.fh, buffer: header })) !== BLOB_HEADER_BYTES) throw integrity("filestore: short blob header");
  parseBlobHeader(header);
  return input.fileSize - BLOB_HEADER_BYTES;
}
async function openVerifiedBlob(target: string): Promise<{ fh: FileHandle; size: number }> {
  const st = await assertSafeFileTarget(target);
  const bad = st === undefined || st.size < BLOB_HEADER_BYTES;
  if (bad) throw integrity("filestore: blob file is missing or smaller than its header");
  const fh = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const size = await readVerifiedHeaderSize({ fh, fileSize: st.size });
    return { fh, size };
  } catch (error) {
    await safeCloseHandle(fh);
    throw error;
  }
}

interface PayloadGenInput { fh: FileHandle; size: number; signal?: AbortSignal }
async function* payloadChunks(input: PayloadGenInput): AsyncGenerator<Uint8Array, void, unknown> {
  let position = BLOB_HEADER_BYTES;
  let remaining = input.size;
  while (remaining > 0) {
    throwIfAborted(input.signal);
    const want = Math.min(remaining, READ_CHUNK_BYTES);
    const buffer = new Uint8Array(want);
    const { bytesRead } = await input.fh.read(buffer, 0, want, position);
    if (bytesRead === 0) throw integrity("filestore: blob ended before expected payload size");
    position += bytesRead;
    remaining -= bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}
interface PumpState { closed: boolean; done?: Promise<void> }
type DoneFn = () => Promise<void>;
async function pullGen(state: PumpState, gen: AsyncGenerator<Uint8Array, void, unknown>, controller: ReadableStreamDefaultController<Uint8Array>, finish: DoneFn): Promise<void> {
  try {
    const { done, value } = await gen.next();
    if (done) { state.closed = true; await finish(); controller.close(); return; }
    controller.enqueue(value);
  } catch (error) {
    state.closed = true;
    await Promise.resolve(gen.return(undefined)).catch(() => undefined);
    await finish();
    controller.error(toBackendError(error));
  }
}
function payloadStreamOf(input: PayloadGenInput): ReadableStream<Uint8Array> {
  const state: PumpState = { closed: false };
  const gen = payloadChunks(input);
  const finish: DoneFn = () => (state.done ??= safeCloseHandle(input.fh));
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) { if (!state.closed) await pullGen(state, gen, controller, finish); },
      async cancel(reason) {
        if (state.closed) return;
        state.closed = true;
        await Promise.resolve(gen.return(reason as void)).catch(() => undefined);
        await finish();
      },
    },
    { highWaterMark: 0 },
  );
}

async function childNames(input: { dir: string; pattern: RegExp; dirs: boolean }): Promise<string[]> {
  const entries = await fs.readdir(input.dir, { withFileTypes: true }).catch((error: unknown) => {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  });
  const matches = (entry: Dirent): boolean => (input.dirs ? entry.isDirectory() : entry.isFile()) && !entry.isSymbolicLink() && input.pattern.test(entry.name);
  return entries.filter(matches).map((entry) => entry.name);
}
async function listBbKeys(input: { dir: string; prefix: string }): Promise<string[]> {
  const files = await childNames({ dir: input.dir, pattern: KEY_RE, dirs: false });
  return files.filter((name) => name.startsWith(input.prefix));
}
async function listAaBlobs(input: { blobsDir: string; aa: string; prefix: string }): Promise<string[]> {
  const aaDir = join(input.blobsDir, input.aa);
  const bbList = input.prefix.length >= 4 ? [input.prefix.slice(2, 4)] : await childNames({ dir: aaDir, pattern: SHARD_DIR_RE, dirs: true });
  const groups = await Promise.all(bbList.map((bb) => listBbKeys({ dir: join(aaDir, bb), prefix: input.prefix })));
  return groups.flat();
}
async function listBlobsUnderPrefix(input: { blobsDir: string; prefix: string }): Promise<string[]> {
  const aaList = input.prefix.length >= 2 ? [input.prefix.slice(0, 2)] : await childNames({ dir: input.blobsDir, pattern: SHARD_DIR_RE, dirs: true });
  const groups = await Promise.all(aaList.map((aa) => listAaBlobs({ blobsDir: input.blobsDir, aa, prefix: input.prefix })));
  return groups.flat().sort();
}
async function removeStaleTemp(input: { file: string; minAgeMs: number }): Promise<boolean> {
  const st = await lstatIfExists(input.file);
  const stale = st !== undefined && st.isFile() && !st.isSymbolicLink() && Date.now() - st.mtimeMs >= input.minAgeMs;
  if (!stale) return false;
  return fs.unlink(input.file).then(() => true, () => false);
}

class NodeFileBlobBackend implements FileStoreBackend {
  readonly name = "file";
  private readonly blobsDir: string;

  constructor(options: NodeFileBackendOptions) {
    this.blobsDir = resolveBlobsDir(options);
  }

  private dirQuery(key: string, create: boolean): { blobsDir: string; segments: string[]; create: boolean } {
    const parts = keyParts(key);
    return { blobsDir: this.blobsDir, segments: [parts[0], parts[1]], create };
  }

  private keyPath(key: string): string {
    return pathForParts(this.blobsDir, keyParts(key));
  }

  async put(stream: ReadableStream<Uint8Array>, options: BackendPutOptions = {}): Promise<BackendPutResult> {
    try {
      assertPlainStream(stream);
      validateBackendPutOptions(options);
      throwIfAborted(options.signal);
      const tmpOk = await safeDirectory({ blobsDir: this.blobsDir, segments: [".tmp"], create: true });
      if (!tmpOk) throw invalid("filestore: temp directory unavailable");
      const tmpPath = join(this.blobsDir, ".tmp", `${randomUUID()}.tmp`);
      return await writeTempAndCommitBlob({ blobsDir: this.blobsDir, tmpPath, stream, maxBytes: options.maxBytes, options });
    } catch (error) {
      throw toBackendError(error);
    }
  }

  async get(key: string, options: BackendGetOptions = {}): Promise<BackendGetResult | undefined> {
    try {
      throwIfAborted(options.signal);
      if (!(await safeDirectory(this.dirQuery(key, false)))) return undefined;
      const target = this.keyPath(key);
      const st = await assertSafeFileTarget(target);
      if (!st) return undefined;
      if (st.size < BLOB_HEADER_BYTES) throw integrity("filestore: blob file is smaller than its header");
      const opened = await openVerifiedBlob(target);
      return { stream: payloadStreamOf({ fh: opened.fh, size: opened.size, signal: options.signal }), size: opened.size };
    } catch (error) {
      throw toBackendError(error);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      if (!(await safeDirectory(this.dirQuery(key, false)))) return;
      const target = this.keyPath(key);
      const st = await lstatIfExists(target);
      if (!st) return;
      if (isRealDir(st)) throw invalid("filestore: refusing to delete directory at blob path");
      await fs.unlink(target);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return;
      throw toBackendError(error);
    }
  }

  async stat(key: string): Promise<BackendStat | undefined> {
    try {
      if (!(await safeDirectory(this.dirQuery(key, false)))) return undefined;
      const st = await assertSafeFileTarget(this.keyPath(key));
      if (!st) return undefined;
      if (st.size < BLOB_HEADER_BYTES) throw integrity("filestore: blob file is smaller than its header");
      return { size: st.size - BLOB_HEADER_BYTES, storedSize: st.size, mtimeMs: st.mtimeMs };
    } catch (error) {
      throw toBackendError(error);
    }
  }

  async list(prefix = ""): Promise<string[]> {
    try {
      assertListPrefix(prefix);
      return await listBlobsUnderPrefix({ blobsDir: this.blobsDir, prefix });
    } catch (error) {
      throw toBackendError(error);
    }
  }

  /** Best-effort cleanup of stale `.tmp` files older than `minAgeMs`. */
  async cleanupTemps(minAgeMs = 0): Promise<number> {
    if (!isNonNegSafeInt(minAgeMs)) throw invalid("filestore: cleanupTemps minAgeMs must be a non-negative integer");
    try {
      const query = { blobsDir: this.blobsDir, segments: [".tmp"], create: false };
      if (!(await safeDirectory(query))) return 0;
      const tmpDir = join(this.blobsDir, ".tmp");
      const names = (await fs.readdir(tmpDir)).filter((name) => name.endsWith(".tmp"));
      const done = await Promise.all(names.map((name) => removeStaleTemp({ file: join(tmpDir, name), minAgeMs })));
      return done.filter(Boolean).length;
    } catch (error) {
      throw toBackendError(error);
    }
  }

  async close(): Promise<void> {
    // Per-operation handles are closed on stream EOF/cancel; nothing long-lived to close.
  }
}

/**
 * Creates the default Node `file` implementation of `FileStoreBackend` rooted at
 * `<dataDir>/<subDir ?? "filestore">/blobs`. Atomic temp+fsync+hardlink exclusive
 * placement; every key is strict sha256 hex; symlinks/junctions are refused.
 */
export function createNodeFileBackend(options: NodeFileBackendOptions): FileStoreBackend {
  return new NodeFileBlobBackend(options);
}

/**
 * Attaches `createFileBackend` to a `HostApi` object so `filesStoreModule` and
 * `createFileStore` resolve the default `file` backend without importing host-node.
 */
export function attachNodeFileBackend<T extends HostApi>(
  host: T,
  options: Omit<NodeFileBackendOptions, "dataDir"> = {},
): T & FileStoreBackendProvider {
  return {
    ...host,
    createFileBackend(extra: { subDir?: string } = {}): FileStoreBackend {
      return createNodeFileBackend({ dataDir: host.dataDir, subDir: extra.subDir ?? options.subDir });
    },
  };
}
