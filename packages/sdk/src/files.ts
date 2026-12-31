// SPDX-License-Identifier: MPL-2.0
/**
 * File storage contracts (`files.store@1`) frozen in ADR-0006 and enforced by R-010.
 *
 * Invariants shared with ADR-0006 / R-010 and `@roost/filestore`:
 * - Physical blobs are content-addressed by lowercase hex SHA-256 of the logical
 *   payload (before compression or future encryption), framed on storage as
 *   `magic(4B "ROFS") + version(u8=1) + codec(u8, 0=raw) + flags(u32 BE=0)` + payload.
 *   Stored blob path is `filestore/blobs/<sha[0:2]>/<sha[2:4]>/<sha>` under dataDir.
 * - `FileRef` is an opaque logical asset id (`fil_<32 hex>`), never a filesystem path
 *   or raw sha256. Three-tier model: `file` (content) <- `asset` (`FileRef`, kind,
 *   metadata) <- `usage` (pins). Only unreferenced assets (`usageCount === 0`) are
 *   evicted by kind TTL/quota during `sweep`; `file` rows are removed only when no
 *   `asset` references them.
 * - Reserved fields are explicitly rejected with `ROOST-E-FILES-002` rather than
 *   silently ignored: `codec` other than `"raw"`, `encrypt` other than
 *   `undefined`/`false`, `versionOf`, `retentionPolicy`, and `list.meta` filters.
 * - Cross-module methods return Promises so worker/process proxies can forward
 *   them (plan §2.8 async contract); `onFileEvent` still invokes handlers through
 *   a synchronous in-process callback list.
 */

/** Opaque logical file asset identifier; never construct from user paths. */
export type FileRef = string & { readonly __brand?: "FileRef" };

/** Storage lifecycle kind (open string set, like `MessageModality`). */
export type FileKind =
  | "inbound-attachment"
  | "image"
  | "sticker"
  | "audio"
  | "document"
  | "generated"
  | "temp"
  | (string & {});

/** Well-known kind names for discovery; unknown well-formed kinds are allowed. */
export const KNOWN_KINDS: readonly string[] = Object.freeze([
  "inbound-attachment",
  "image",
  "sticker",
  "audio",
  "document",
  "generated",
  "temp",
]);

/** Strict runtime shape of a `FileRef` (`fil_` + 32 lowercase hex chars). */
export function isFileRef(value: unknown): value is FileRef {
  return typeof value === "string" && /^fil_[0-9a-f]{32}$/.test(value);
}

/** Opaque JSON metadata bag; filestore never interprets it. `_v` is a schema version slot. */
export interface FileMeta {
  _v?: number;
  [key: string]: unknown;
}

/** Per-kind retention and quota policy. `0` disables TTL/byte/entry caps where noted. */
export interface KindRetention {
  /** Max age in ms for an asset with zero `usage` rows; `0` disables TTL expiry. */
  ttlMs: number;
  /** Max logical bytes of that kind; `0` disables the byte quota. */
  maxBytes: number;
  /** Max logical bytes of a single file (must be > 0). */
  maxFileBytes: number;
  /** Max asset rows of that kind; `0` disables the entry quota. */
  maxEntries: number;
  /** Reserved callback hook; any defined value is rejected with 002 in this version. */
  retentionPolicy?: (entry: RetentionEntry) => boolean;
}

/** Entry view type reserved for future retentionPolicy callbacks. */
export interface RetentionEntry {
  ref: FileRef;
  kind: FileKind;
  size: number;
  sha256: string;
  createdAt: number;
  lastAccessAt: number;
  usageCount: number;
  meta?: FileMeta;
}

export interface PutOptions {
  kind: FileKind;
  /** Raw bytes input (exactly one of `bytes` or `stream` is required). */
  bytes?: Uint8Array;
  /** Streaming input (exactly one of `bytes` or `stream` is required). */
  stream?: ReadableStream<Uint8Array>;
  /** Display filename only; never a path and never used in blob paths. */
  filename?: string;
  /** Bare lowercase MIME `type/subtype` without parameters; verified against magic bytes. */
  contentType?: string;
  meta?: FileMeta;
  /** Only `"raw"` is implemented; `"zstd"` or any other value fails with 002. */
  codec?: "raw" | "zstd";
  /** Reserved encryption flag: `true` (and non-booleans) fail with 002. */
  encrypt?: boolean;
  /** Reserved version chain link; any defined value fails with 002. */
  versionOf?: FileRef;
  /** Origin scope (e.g. `resolveScopeId` `scp2_` id); scoped handles cannot forge another scope. */
  scopeId?: string;
  /** Optional expected SHA-256 assertion; mismatch fails with 004 before commit. */
  expectedSha256?: string;
  signal?: AbortSignal;
}

export interface PutResult {
  ref: FileRef;
  /** True when the content-addressed blob already existed before this `put`. */
  deduped: boolean;
}

export interface GetOptions {
  signal?: AbortSignal;
}

/** Verified-on-read stream result: hash mismatch aborts the stream at EOF with 004. */
export interface GetResult {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
  size: number;
  sha256: string;
  filename?: string;
}

export interface GetBytesOptions {
  /** Upper bound for in-memory read; must be a positive safe integer. */
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface GetBytesResult {
  bytes: Uint8Array;
  contentType: string;
  size: number;
  sha256: string;
  filename?: string;
}

export interface FileStat {
  kind: FileKind;
  filename?: string;
  contentType: string;
  size: number;
  sha256: string;
  createdAt: number;
  lastAccessAt: number;
  usageCount: number;
  meta?: FileMeta;
  quarantined: boolean;
}

export interface ListOptions {
  kind?: FileKind;
  /** Filters assets with `createdAt < olderThan` (epoch ms). */
  olderThan?: number;
  limit?: number;
  /** Reserved meta filter; any defined value fails with 002 (never ignored). */
  meta?: Record<string, unknown>;
}

export interface RetainOptions {
  ref: FileRef;
  /** Usage category/permission grain (e.g. message, module, session). */
  refKind: string;
  /** Opaque source identifier (e.g. message id); never echoed in errors. */
  refId: string;
}

export interface ReleaseOptions {
  ref: FileRef;
  refKind: string;
  refId: string;
}

export interface QuarantineOptions {
  ref: FileRef;
  reason: string;
}

export interface SweepOptions {
  kind?: FileKind;
  dryRun?: boolean;
}

export interface SweepResult {
  removedFiles: number;
  removedAssets: number;
  freedBytes: number;
}

export interface KindStats {
  count: number;
  bytes: number;
}

export interface StoreStats {
  files: number;
  assets: number;
  usages: number;
  bytes: number;
  perKind: Record<string, KindStats>;
}

export interface VerifyOptions {
  ref: FileRef;
  signal?: AbortSignal;
}

export interface VerifyResult {
  ok: boolean;
  expectedSha256: string;
  actualSha256: string;
}

export interface ExportOptions {
  kind?: FileKind;
  limit?: number;
  signal?: AbortSignal;
}

export interface ImportOptions {
  /** Re-create usage rows under the importing handle's owner; default true. */
  preserveUsages?: boolean;
  signal?: AbortSignal;
}

export interface ImportResult {
  importedAssets: number;
  importedUsages: number;
}

/** Lifecycle event payloads for `onFileEvent` (synchronous local dispatch). */
export type FileStoreEvent =
  | { type: "created"; ref: FileRef; sha256: string; kind: FileKind; at: number }
  | { type: "deleted"; ref: FileRef; sha256: string; kind: FileKind; at: number }
  | { type: "quarantined"; ref: FileRef; sha256: string; reason: string; at: number }
  | { type: "swept"; removedFiles: number; removedAssets: number; freedBytes: number; at: number };

/** Handle-level permission binding; `usage` rows are owned by `owner`. */
export interface FileScopeOptions {
  owner: string;
  scopeId?: string;
  /** Put/list restrictions; `get`/`stat` additionally allow own-owner assets. */
  allowedKinds?: readonly string[];
  /** When set, `retain`/`release` may only use these `refKind` values. */
  allowedRefKinds?: readonly string[];
  /** Scoped handles default to false for quarantine and sweep (least privilege). */
  allowQuarantine?: boolean;
  allowSweep?: boolean;
}

/** Public serializable configuration of the filestore module (`FilesStoreConfig`). */
export interface FilesStoreConfig {
  /** Database path relative to dataDir; default `"filestore/files.sqlite"`. */
  dbFile?: string;
  busyTimeoutMs?: number;
  owner?: string;
  scopeId?: string;
  allowedKinds?: readonly string[];
  allowedRefKinds?: readonly string[];
  allowQuarantine?: boolean;
  allowSweep?: boolean;
  /** Overrides applied on top of built-in per-kind defaults. */
  defaultKindPolicy?: Partial<KindRetention>;
  /** Per-kind policy overrides keyed by well-formed kind name (unknown keys rejected). */
  kinds?: Record<string, Partial<KindRetention>>;
  /** Policy for well-formed kinds outside `KNOWN_KINDS`; default `"temp"`. */
  unknownKindPolicy?: "temp" | "reject";
  /** Allow active HTML/SVG MIME on put; default false (always fail-closed by default). */
  allowActiveContent?: boolean;
  /** Max serialized UTF-8 bytes of `meta`; default 32768. */
  maxMetaBytes?: number;
  /** Minimum age in ms before orphan blob files on backend are reaped; default 60000. */
  orphanMinAgeMs?: number;
}

/** Kernel module configuration (`filesStoreModule`). */
export interface FilesStoreModuleConfig extends FilesStoreConfig {
  /** Blob backend instance; when omitted resolved from `host.createFileBackend`. */
  backend?: FileStoreBackend;
  /** Declared backend kind (`"file"` default); `"s3"` without instance fails with 002. */
  backendKind?: string;
}

/**
 * Public service contract `files.store@1`. All methods return Promises per plan §2.8.
 * Scoping: `get`/`stat`/`retain` require kind/owner visibility; `retain`/`release`
 * operate only on `usage` rows owned by the handle's `owner` and permitted `refKind`.
 */
export interface FilesStoreService {
  put(options: PutOptions): Promise<PutResult>;
  get(ref: FileRef, options?: GetOptions): Promise<GetResult>;
  getBytes(ref: FileRef, options?: GetBytesOptions): Promise<GetBytesResult>;
  stat(ref: FileRef): Promise<FileStat>;
  list(options?: ListOptions): Promise<FileRef[]>;
  retain(options: RetainOptions): Promise<void>;
  release(options: ReleaseOptions): Promise<void>;
  quarantine(options: QuarantineOptions): Promise<void>;
  sweep(options?: SweepOptions): Promise<SweepResult>;
  stats(): Promise<StoreStats>;
  verify(options: VerifyOptions): Promise<VerifyResult>;
  export(options?: ExportOptions): Promise<ReadableStream<Uint8Array>>;
  import(source: ReadableStream<Uint8Array>, options?: ImportOptions): Promise<ImportResult>;
  onFileEvent(handler: (event: FileStoreEvent) => void): Promise<() => void>;
  dispose(): Promise<void>;
}

export interface BackendPutOptions {
  /** Max payload bytes to accept while streaming; exceeding aborts and cleans tmp. */
  maxBytes?: number;
  expectedSha256?: string;
  /** Pre-commit predicate (e.g. sha256 blocklist check); false skips commit cleanly. */
  accept?: (sha256: string) => boolean;
  signal?: AbortSignal;
}

export interface BackendPutResult {
  /** Lowercase hex sha256 of the logical payload. */
  key: string;
  /** Logical payload bytes (excluding 10-byte header). */
  size: number;
  /** Total stored bytes including header. */
  storedSize: number;
  deduped: boolean;
  /** False only when `accept` rejected before commit. */
  committed: boolean;
}

export interface BackendGetOptions {
  signal?: AbortSignal;
}

export interface BackendGetResult {
  /** Payload-only stream (header already validated and stripped). */
  stream: ReadableStream<Uint8Array>;
  /** Expected logical payload size in bytes. */
  size: number;
}

export interface BackendStat {
  /** Logical payload size in bytes (stored size minus header). */
  size: number;
  storedSize: number;
  mtimeMs: number;
}

/**
 * Content-addressed blob backend abstraction (file now, S3 later). Operates on
 * logical payload streams keyed by sha256 hex; backends persist the Roost blob
 * header framing and validate it on read. Implementations must never overwrite an
 * existing immutable blob and must keep writes atomic.
 */
export interface FileStoreBackend {
  readonly name: string;
  put(stream: ReadableStream<Uint8Array>, options?: BackendPutOptions): Promise<BackendPutResult>;
  get(key: string, options?: BackendGetOptions): Promise<BackendGetResult | undefined>;
  delete(key: string): Promise<void>;
  stat(key: string): Promise<BackendStat | undefined>;
  /** Lists stored sha256 keys, optionally filtered by a 1-4 hex prefix. */
  list(prefix?: string): Promise<string[]>;
  /** Optional resource cleanup hook (e.g. HTTP agent/client close for S3). */
  close?(): Promise<void>;
}

/** Optional capability on `host@1` implementations to construct a default backend. */
export interface FileStoreBackendProvider {
  createFileBackend(options?: { subDir?: string }): FileStoreBackend;
}

export const FILE_ERROR_CODES = {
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
} as const;

export type FileStoreErrorCode = (typeof FILE_ERROR_CODES)[keyof typeof FILE_ERROR_CODES];

/** Typed error for files.store@1; messages must never carry raw paths, URLs or payloads. */
export class FileStoreError extends Error {
  readonly code: FileStoreErrorCode;
  constructor(code: FileStoreErrorCode, message: string) {
    super(message);
    this.name = "FileStoreError";
    this.code = code;
  }
}

/** Blob file header layout (`magic(4B) + version(u8) + codec(u8) + flags(u32 BE)`). */
export const BLOB_MAGIC = "ROFS";
export const BLOB_FORMAT_VERSION = 1;
export const BLOB_CODEC_RAW = 0;
/** Reserved codec id for future `"zstd"` blobs; rejected by `parseBlobHeader` today. */
export const BLOB_CODEC_ZSTD = 1;
export const BLOB_HEADER_BYTES = 10;

interface BlobHeaderOptions { codec?: number; flags?: number }
interface BlobHeaderFields { version: number; codec: number; flags: number }

const isByteValue = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 255;
const isUint32Value = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const isRawUnflagged = (codec: number, flags: number): boolean => codec === BLOB_CODEC_RAW && flags === 0;
const headerError = (message: string): FileStoreError => new FileStoreError(FILE_ERROR_CODES.INTEGRITY_ERROR, message);

function headerViewOf(header: Uint8Array): DataView {
  if (header.byteLength < BLOB_HEADER_BYTES) throw headerError("filestore: blob header is truncated");
  const magicOk = header[0] === 0x52 && header[1] === 0x4f && header[2] === 0x46 && header[3] === 0x53;
  if (!magicOk) throw headerError("filestore: blob header magic mismatch");
  return new DataView(header.buffer, header.byteOffset, header.byteLength);
}

/** Encodes the fixed 10-byte Roost blob header (big-endian flags). */
export function encodeBlobHeader(options: BlobHeaderOptions = {}): Uint8Array {
  const codec = options.codec ?? BLOB_CODEC_RAW;
  const flags = options.flags ?? 0;
  if (!isByteValue(codec)) throw new Error("filestore: invalid header codec byte");
  if (!isUint32Value(flags)) throw new Error("filestore: invalid header flags u32");
  const out = new Uint8Array([0x52, 0x4f, 0x46, 0x53, 0, 0, 0, 0, 0, 0]);
  const view = new DataView(out.buffer);
  view.setUint8(4, BLOB_FORMAT_VERSION);
  view.setUint8(5, codec);
  view.setUint32(6, flags, false);
  return out;
}

/**
 * Validates and parses a 10-byte blob header. Unknown magic, version, codec or
 * non-zero flags are refused (Borg mandatory-feature-flag principle): future
 * formats are never misread as raw plaintext.
 */
export function parseBlobHeader(header: Uint8Array): BlobHeaderFields {
  const view = headerViewOf(header);
  const fields = { version: view.getUint8(4), codec: view.getUint8(5), flags: view.getUint32(6, false) };
  if (fields.version !== BLOB_FORMAT_VERSION) throw headerError("filestore: unsupported blob format version");
  if (!isRawUnflagged(fields.codec, fields.flags)) throw headerError("filestore: unsupported blob codec or feature flags");
  return fields;
}
