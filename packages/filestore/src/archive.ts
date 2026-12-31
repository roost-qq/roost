// SPDX-License-Identifier: MPL-2.0
/**
 * Streaming NDJSON export/import with pure JS canonical base64 (ADR-0006 §12).
 * Bounded line buffer (4 MiB max line) and keyset-paged export keep memory flat.
 */
import { FileStoreError, FILE_ERROR_CODES } from "@roost/sdk";
import type { FileMeta, FileRef, ImportResult } from "@roost/sdk";
import { assertAllowedKeys, assertPlainRecord, assignOptional, failInvalid, validateKindName, validateRefId, validateRefKind, } from "./config.js";
import { serializeMeta, validateContentType, validateFilename } from "./validate.js";
import { cancelReaderBounded, closedError, readWithAbort, releaseReader, streamFromAsyncGenerator } from "./stream.js";
const FORMAT_NAME = "roost.filestore-export";
const FORMAT_VERSION = 1;
const EXPORT_CHUNK_BYTES = 64 * 1024;
const EXPORT_PAGE_SIZE = 200;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_USAGES_PER_ENTRY = 10_000;
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_REV = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_CHARS.length; i += 1) t[B64_CHARS.charCodeAt(i)] = i;
  return t;
})();
const archiveCorrupt = (m: string): FileStoreError => new FileStoreError(FILE_ERROR_CODES.INTEGRITY_ERROR, m);
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const charVal = (text: string, index: number): number => (text[index] === "=" ? 0 : B64_REV[text.charCodeAt(index)] ?? 0);
const padCount = (text: string): number => (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0);
const isBase64Shape = (t: unknown): t is string => typeof t === "string" && t.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(t);
export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.byteLength; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64_CHARS[(n >>> 18) & 63]! + B64_CHARS[(n >>> 12) & 63]! + B64_CHARS[(n >>> 6) & 63]! + B64_CHARS[n & 63]!;
  }
  const rest = bytes.byteLength - i;
  if (rest === 1) out += B64_CHARS[(bytes[i]! >>> 2) & 63]! + B64_CHARS[(bytes[i]! << 4) & 63]! + "==";
  if (rest === 2) out += B64_CHARS[(bytes[i]! >>> 2) & 63]! + B64_CHARS[((bytes[i]! << 4) | (bytes[i + 1]! >>> 4)) & 63]! + B64_CHARS[(bytes[i + 1]! << 2) & 63]! + "=";
  return out;
}
export function decodeBase64Strict(text: string): Uint8Array {
  if (!isBase64Shape(text)) throw archiveCorrupt("filestore: archive contains invalid base64 data");
  const outLen = (text.length / 4) * 3 - (text.length === 0 ? 0 : padCount(text));
  const triples: number[] = [];
  for (let i = 0; i < text.length; i += 4) {
    const t = (charVal(text, i) << 18) | (charVal(text, i + 1) << 12) | (charVal(text, i + 2) << 6) | charVal(text, i + 3);
    triples.push((t >>> 16) & 0xff, (t >>> 8) & 0xff, t & 0xff);
  }
  const out = Uint8Array.from(triples.slice(0, outLen));
  if (encodeBase64(out) !== text) throw archiveCorrupt("filestore: archive base64 is not canonical");
  return out;
}
const isBytesChunk = (v: unknown): v is Uint8Array => v instanceof Uint8Array;
class NdjsonLineReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private parts: Uint8Array[] = [];
  private size = 0;
  private carry: Uint8Array = new Uint8Array(0);
  private eof = false;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly signal?: AbortSignal;
  constructor(stream: ReadableStream<Uint8Array>, signal?: AbortSignal) { this.reader = stream.getReader(); this.signal = signal; }
  async next(): Promise<string | undefined> {
    for (;;) {
      if (this.carry.byteLength > 0) {
        const line = this.takeCarryLine();
        if (line !== undefined) return line;
      }
      if (this.eof) return this.finishEof();
      await this.readMore();
    }
  }
  private async readMore(): Promise<void> {
    const { done, value } = await readWithAbort(this.reader, this.signal);
    if (done) { this.eof = true; return; }
    if (!isBytesChunk(value)) throw archiveCorrupt("filestore: archive stream yielded non-bytes chunk");
    this.carry = value;
  }
  private takeCarryLine(): string | undefined {
    const chunk = this.carry;
    const nl = chunk.indexOf(10);
    this.carry = nl === -1 ? new Uint8Array(0) : chunk.slice(nl + 1);
    this.pushPart(nl === -1 ? chunk : chunk.subarray(0, nl));
    return nl === -1 ? undefined : this.partsBytesToString();
  }
  private finishEof(): undefined {
    if (this.parts.length > 0) throw archiveCorrupt("filestore: archive ends without final newline");
    return undefined;
  }
  private pushPart(part: Uint8Array): void {
    if (part.byteLength === 0) return;
    this.size += part.byteLength;
    if (this.size > MAX_LINE_BYTES) failInvalid("filestore: archive line exceeds maximum allowed length");
    this.parts.push(part);
  }
  private partsBytesToString(): string {
    const all = new Uint8Array(this.size);
    let off = 0;
    for (const p of this.parts) { all.set(p, off); off += p.byteLength; }
    this.parts = [];
    this.size = 0;
    return this.decodeBody(all);
  }
  private decodeBody(all: Uint8Array): string {
    const body = all.byteLength > 0 && all[all.byteLength - 1] === 13 ? all.subarray(0, all.byteLength - 1) : all;
    if (body.byteLength === 0) throw archiveCorrupt("filestore: archive contains an empty line");
    try { return this.decoder.decode(body); } catch { throw archiveCorrupt("filestore: archive line is not valid UTF-8"); }
  }
  async cancelAndRelease(reason?: unknown): Promise<void> { await cancelReaderBounded(this.reader, reason); releaseReader(this.reader); }
  release(): void { releaseReader(this.reader); }
}
export interface ExportItem {
  ref: FileRef; kind: string; filename?: string; contentType: string; sha256: string; size: number; createdAt: number; meta?: FileMeta; usages: Array<{ refKind: string; refId: string }>;
}
export interface ImportedPutInput {
  kind: string; filename?: string; contentType: string; meta?: FileMeta; stream: ReadableStream<Uint8Array>; expectedSha256: string; signal?: AbortSignal;
}
export interface ArchiveDeps {
  now: () => number; isClosed: () => boolean; maxMetaBytes: number;
  fetchVisiblePage: (input: { kind?: string; after?: { createdAt: number; id: string }; limit: number }) => ExportItem[];
  openRecordStream: (ref: FileRef, signal?: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
  putImported: (input: ImportedPutInput) => Promise<FileRef>;
  retainImported: (ref: FileRef, refKind: string, refId: string) => Promise<void>;
}
type Cursor = { createdAt: number; id: string };
const sliceChunkBytes = (value: Uint8Array): Uint8Array[] =>
  Array.from({ length: Math.ceil(value.byteLength / EXPORT_CHUNK_BYTES) }, (_, k) =>
    value.subarray(k * EXPORT_CHUNK_BYTES, Math.min((k + 1) * EXPORT_CHUNK_BYTES, value.byteLength)))
    .filter((s) => s.byteLength > 0);
const encodeChunkLines = (chunk: Uint8Array): Uint8Array => utf8(`${JSON.stringify({ type: "bytes", b64: encodeBase64(chunk) })}\n`);
async function* encodeStreamChunks(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await readWithAbort(reader, signal);
      if (done) break;
      yield* sliceChunkBytes(value).map(encodeChunkLines);
    }
  } finally {
    await cancelReaderBounded(reader);
    releaseReader(reader);
  }
}
const isSkippableExportError = (e: unknown): boolean =>
  e instanceof FileStoreError && (e.code === FILE_ERROR_CODES.QUARANTINED || e.code === FILE_ERROR_CODES.NOT_FOUND);
async function openItemOrSkip(deps: ArchiveDeps, ref: FileRef, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | undefined> {
  try { return await deps.openRecordStream(ref, signal); }
  catch (error) {
    if (isSkippableExportError(error)) return undefined;
    throw error;
  }
}
function entryLine(item: ExportItem): Uint8Array {
  const base = { type: "entry", kind: item.kind, contentType: item.contentType, sha256: item.sha256, size: item.size, usages: item.usages };
  const merged = { ...base, ...(item.filename !== undefined ? { filename: item.filename } : {}), ...(item.meta !== undefined ? { meta: item.meta } : {}) };
  return utf8(`${JSON.stringify(merged)}\n`);
}
interface PageContext { after: Cursor | undefined; emitted: number }
async function* exportPageBatch(deps: ArchiveDeps, page: ExportItem[], signal: AbortSignal | undefined, ctx: PageContext): AsyncGenerator<Uint8Array> {
  for (const item of page) {
    const stream = await openItemOrSkip(deps, item.ref, signal);
    ctx.after = { createdAt: item.createdAt, id: item.ref };
    if (!stream) continue;
    yield entryLine(item);
    yield* encodeStreamChunks(stream, signal);
    yield utf8(`${JSON.stringify({ type: "end" })}\n`);
    ctx.emitted += 1;
  }
}
const isExportAborted = (options: { signal?: AbortSignal }): boolean => Boolean(options.signal?.aborted);
function pageSizeLimit(options: { limit?: number }, emitted: number): number {
  if (options.limit === undefined) return EXPORT_PAGE_SIZE;
  return Math.max(0, Math.min(EXPORT_PAGE_SIZE, options.limit - emitted));
}
const isExportPageEnd = (limit: number, pageLen: number): boolean => limit <= 0 || pageLen === 0;
async function* exportPages(deps: ArchiveDeps, options: { kind?: string; limit?: number; signal?: AbortSignal }): AsyncGenerator<Uint8Array> {
  yield utf8(`${JSON.stringify({ type: "header", format: FORMAT_NAME, version: FORMAT_VERSION, createdAt: deps.now() })}
`);
  const ctx: PageContext = { after: undefined, emitted: 0 };
  for (;;) {
    if (isExportAborted(options)) throw new FileStoreError(FILE_ERROR_CODES.ABORTED, "filestore: operation aborted");
    if (deps.isClosed()) throw closedError();
    const limit = pageSizeLimit(options, ctx.emitted);
    const page = limit <= 0 ? [] : deps.fetchVisiblePage({ kind: options.kind, after: ctx.after, limit });
    if (isExportPageEnd(limit, page.length)) return;
    yield* exportPageBatch(deps, page, options.signal, ctx);
  }
}
export function createExportStream(deps: ArchiveDeps, options: { kind?: string; limit?: number; signal?: AbortSignal }, onSettled?: () => void): ReadableStream<Uint8Array> {
  return streamFromAsyncGenerator(exportPages(deps, options), onSettled);
}
interface EntrySpec { kind: string; filename?: string; contentType: string; sha256: string; size: number; meta?: FileMeta; usages: Array<{ refKind: string; refId: string }> }
const isShaHexString = (v: unknown): boolean => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const isEntrySize = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isUsagesList = (v: unknown): boolean => Array.isArray(v) && v.length <= MAX_USAGES_PER_ENTRY;
function parseUsageItem(item: unknown): { refKind: string; refId: string } {
  const r = assertPlainRecord(item, "usage entry");
  assertAllowedKeys(r, ["refKind", "refId"], "archive usage entry");
  return { refKind: validateRefKind(r.refKind), refId: validateRefId(r.refId) };
}
function parseUsages(raw: unknown): Array<{ refKind: string; refId: string }> {
  if (!isUsagesList(raw)) throw archiveCorrupt("filestore: archive entry usages must be a bounded array");
  return (raw as unknown[]).map(parseUsageItem);
}
function parseEntrySpec(input: { obj: Record<string, unknown>; maxMetaBytes: number }): EntrySpec {
  const { obj, maxMetaBytes } = input;
  assertAllowedKeys(obj, ["type", "kind", "filename", "contentType", "sha256", "size", "meta", "usages"], "archive entry");
  const kind = validateKindName(obj.kind);
  const contentType = validateContentType(obj.contentType);
  if (contentType === undefined) throw archiveCorrupt("filestore: archive entry is missing contentType");
  if (!isShaHexString(obj.sha256)) throw archiveCorrupt("filestore: archive entry sha256 is malformed");
  if (!isEntrySize(obj.size)) throw archiveCorrupt("filestore: archive entry size is invalid");
  const meta = serializeMeta(obj.meta, maxMetaBytes);
  const spec: EntrySpec = { kind, contentType, sha256: obj.sha256 as string, size: obj.size as number, usages: parseUsages(obj.usages) };
  assignOptional(spec, "filename", validateFilename(obj.filename));
  assignOptional(spec, "meta", meta.value);
  return spec;
}
type BytesStep = { kind: "end" } | { kind: "bytes"; bytes: Uint8Array };
function parseBytesLine(line: string): BytesStep {
  const obj = parseJsonObject(line, "bytes record");
  if (obj.type === "end") { assertAllowedKeys(obj, ["type"], "archive end record"); return { kind: "end" }; }
  if (obj.type !== "bytes") throw archiveCorrupt("filestore: archive expected bytes or end record");
  assertAllowedKeys(obj, ["type", "b64"], "archive bytes record");
  if (typeof obj.b64 !== "string") throw archiveCorrupt("filestore: archive bytes record missing b64");
  return { kind: "bytes", bytes: decodeBase64Strict(obj.b64) };
}
const isPlainJsonRecord = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);
function parseJsonObject(line: string, label: string): Record<string, unknown> {
  const parsed = parseJsonSafe(line, label);
  if (!isPlainJsonRecord(parsed)) throw archiveCorrupt(`filestore: archive ${label} must be a JSON object`);
  return parsed as Record<string, unknown>;
}
function parseJsonSafe(line: string, label: string): unknown {
  try { return JSON.parse(line); } catch { throw archiveCorrupt(`filestore: archive ${label} is not valid JSON`); }
}
interface PayloadCursor { total: number; completed: boolean }
async function nextPayloadBytes(lines: NdjsonLineReader, cursor: PayloadCursor, spec: EntrySpec): Promise<Uint8Array | undefined> {
  const line = await lines.next();
  if (line === undefined) throw archiveCorrupt("filestore: archive ended before asset end record");
  const step = parseBytesLine(line);
  if (step.kind === "end") {
    if (cursor.total !== spec.size) throw archiveCorrupt("filestore: archive asset byte count does not match declared size");
    cursor.completed = true;
    return undefined;
  }
  cursor.total += step.bytes.byteLength;
  if (cursor.total > spec.size) throw archiveCorrupt("filestore: archive asset exceeds declared byte count");
  return step.bytes;
}
function createEntryPayloadStream(lines: NdjsonLineReader, spec: EntrySpec, onFinished: (completed: boolean) => void): ReadableStream<Uint8Array> {
  const cursor: PayloadCursor = { total: 0, completed: false };
  async function* generate(): AsyncGenerator<Uint8Array> {
    try {
      for (;;) {
        if (cursor.completed) return;
        const bytes = await nextPayloadBytes(lines, cursor, spec);
        if (bytes === undefined) return;
        if (bytes.byteLength > 0) yield bytes;
      }
    } finally {
      onFinished(cursor.completed);
    }
  }
  return streamFromAsyncGenerator(generate());
}
async function readArchiveHeader(lines: NdjsonLineReader): Promise<void> {
  const first = await lines.next();
  if (first === undefined) throw archiveCorrupt("filestore: archive is empty");
  const header = parseJsonObject(first, "header");
  if (header.type !== "header") throw archiveCorrupt("filestore: archive is missing header record");
  if (header.format !== FORMAT_NAME || header.version !== FORMAT_VERSION) failInvalid("filestore: unsupported archive format or version");
}
interface ImportProgress { importedAssets: number; importedUsages: number }
async function retainUsages(deps: ArchiveDeps, ref: FileRef, usages: Array<{ refKind: string; refId: string }>): Promise<number> {
  let count = 0;
  for (const u of usages) { await deps.retainImported(ref, u.refKind, u.refId); count += 1; }
  return count;
}
async function importOneEntry(deps: ArchiveDeps, lines: NdjsonLineReader, line: string, options: { preserveUsages: boolean; signal?: AbortSignal }): Promise<number> {
  const record = parseJsonObject(line, "entry");
  if (record.type !== "entry") throw archiveCorrupt("filestore: archive expected an entry record");
  const spec = parseEntrySpec({ obj: record, maxMetaBytes: deps.maxMetaBytes });
  let consumed = false;
  const stream = createEntryPayloadStream(lines, spec, (completed) => { consumed = completed; });
  const ref = await deps.putImported({
    kind: spec.kind, filename: spec.filename, contentType: spec.contentType, meta: spec.meta, stream,
    expectedSha256: spec.sha256, signal: options.signal,
  });
  if (!consumed) throw archiveCorrupt("filestore: import stream did not consume full asset payload");
  return options.preserveUsages ? retainUsages(deps, ref, spec.usages) : 0;
}
async function runImportLoop(deps: ArchiveDeps, lines: NdjsonLineReader, options: { preserveUsages: boolean; signal?: AbortSignal }, progress: ImportProgress): Promise<void> {
  await readArchiveHeader(lines);
  for (;;) {
    if (deps.isClosed()) throw closedError();
    const line = await lines.next();
    if (line === undefined) return;
    progress.importedUsages += await importOneEntry(deps, lines, line, options);
    progress.importedAssets += 1;
  }
}
export async function runImport(deps: ArchiveDeps, source: ReadableStream<Uint8Array>, options: { preserveUsages: boolean; signal?: AbortSignal }): Promise<ImportResult> {
  const lines = new NdjsonLineReader(source, options.signal);
  const progress: ImportProgress = { importedAssets: 0, importedUsages: 0 };
  try {
    await runImportLoop(deps, lines, options, progress);
    return { importedAssets: progress.importedAssets, importedUsages: progress.importedUsages };
  } catch (error) {
    await lines.cancelAndRelease(error);
    throw wrapImportFailure(error, progress.importedAssets);
  } finally {
    lines.release();
  }
}
function wrapImportFailure(error: unknown, importedAssets: number): FileStoreError {
  const suffix = `; assets imported before failure: ${importedAssets}`;
  if (error instanceof FileStoreError) return new FileStoreError(error.code, `${error.message}${suffix}`);
  return new FileStoreError(FILE_ERROR_CODES.IO_ERROR, `filestore: import failed with a storage error${suffix}`);
}
