// SPDX-License-Identifier: MPL-2.0
/** Shared per-store core state (lifecycle, mutex, events, quarantine registry) and pure helpers. */
import type { HostApi, HostDatabase } from "@roost/sdk";
import { FileStoreError, FILE_ERROR_CODES } from "@roost/sdk";
import type { FileRef, FileStoreBackend, FileStoreBackendProvider, FileStoreEvent, KindRetention } from "@roost/sdk";
import { failInvalid, type ResolvedStoreSettings } from "./config.js";
import { applyShaQuarantine, isShaBlacklisted, kindAggregates, withTransaction } from "./db.js";
import { abortedError, cancelReaderBounded, closedError, readWithAbort, releaseReader, streamFromAsyncGenerator } from "./stream.js";
import { Sha256 } from "./sha256.js";
const MAX_FILE_REF_COUNTER = 100_000_000;
export const CORRUPT_QUARANTINE = { blockHash: true, remember: true, strictDb: false } as const;
export const MISSING_BLOB_QUARANTINE = { blockHash: false, remember: false, strictDb: false } as const;
export interface VisibleAssetRef { kind: string; owner: string }
export interface QuarantineCallOptions { blockHash: boolean; remember: boolean; strictDb: boolean }
export const STRICT_QUARANTINE = { blockHash: true, remember: true, strictDb: true } as const;
export function mapError(error: unknown, core?: StoreCore, fallback = "filestore: storage I/O operation failed"): FileStoreError {
  if (error instanceof FileStoreError) return core?.disposed && error.code === FILE_ERROR_CODES.ABORTED ? closedError() : error;
  return new FileStoreError(FILE_ERROR_CODES.IO_ERROR, core?.disposed ? closedError().message : fallback);
}
const isRecordLike = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const hasMethods = (obj: object, names: readonly string[]): boolean =>
  names.every((n) => typeof (obj as Record<string, unknown>)[n] === "function");
export function assertHost(host: unknown): asserts host is HostApi {
  if (!isRecordLike(host)) failInvalid("filestore: valid host@1 instance is required");
  if (!isRecordLike(host.sql)) failInvalid("filestore: host.sql must be an object");
  if (!hasMethods(host.sql, ["open"]) || !hasMethods(host, ["now", "uuid"])) failInvalid("filestore: host@1 is missing required methods");
  if (typeof host.dataDir !== "string") failInvalid("filestore: host.dataDir must be a string");
}
export function assertBackend(value: unknown): FileStoreBackend {
  if (!isRecordLike(value)) failInvalid("filestore: backend must be an object");
  if (!hasMethods(value, ["put", "get", "delete", "stat", "list"])) failInvalid("filestore: backend must implement put/get/delete/stat/list");
  if (typeof value.name !== "string") failInvalid("filestore: backend.name must be a string");
  return value as unknown as FileStoreBackend;
}
export function resolveBackend(options: Record<string, unknown>, host: HostApi): FileStoreBackend {
  if (options.backend !== undefined) return assertBackend(options.backend);
  if (options.backendKind !== undefined && options.backendKind !== "file") {
    failInvalid('filestore: backendKind is reserved; only "file" is built in (pass a custom backend instance for others)');
  }
  const provider = (host as Partial<FileStoreBackendProvider>).createFileBackend;
  if (typeof provider === "function") return assertBackend(provider.call(host, {}));
  failInvalid("filestore: backend is required when host does not provide createFileBackend");
}
export const canSee = (input: { settings: ResolvedStoreSettings; isRoot: boolean; item: VisibleAssetRef }): boolean => {
  const { settings: s, isRoot, item } = input;
  return isRoot || (s.allowedKinds === undefined || s.allowedKinds.includes(item.kind)) || item.owner === s.owner;
};
export function newFileRef(input: { host: HostApi; sha256: string; counter: number }): FileRef {
  const hex = String(input.host.uuid()).replace(/-/g, "").toLowerCase();
  if (/^[0-9a-f]{32}$/.test(hex)) return `fil_${hex}` as FileRef;
  const hash = new Sha256().update(new TextEncoder().encode(`${input.sha256}:${input.counter}:${input.host.now()}`)).digestHex();
  return `fil_${hash.slice(0, 32)}` as FileRef;
}
const isEntryQuotaOver = (count: number, policy: KindRetention): boolean => policy.maxEntries > 0 && count + 1 > policy.maxEntries;
const isByteQuotaOver = (bytes: number, policy: KindRetention, incoming: number): boolean => policy.maxBytes > 0 && bytes + incoming > policy.maxBytes;
export function assertKindQuota(input: { db: HostDatabase; kind: string; policy: KindRetention; incomingBytes: number }): void {
  const agg = kindAggregates(input.db, input.kind)[input.kind] ?? { count: 0, bytes: 0 };
  if (isEntryQuotaOver(agg.count, input.policy)) throw new FileStoreError(FILE_ERROR_CODES.QUOTA_EXCEEDED, "filestore: kind maxEntries quota exceeded");
  if (isByteQuotaOver(agg.bytes, input.policy, input.incomingBytes)) throw new FileStoreError(FILE_ERROR_CODES.QUOTA_EXCEEDED, "filestore: kind maxBytes quota exceeded");
}
interface TrackState { sha: string; size: number; done: boolean }
async function* trackStreamChunks(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal | undefined, state: TrackState): AsyncGenerator<Uint8Array> {
  const hasher = new Sha256();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await readWithAbort(reader, signal);
      if (signal?.aborted) throw abortedError();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new FileStoreError(FILE_ERROR_CODES.INTEGRITY_ERROR, "filestore: payload stream yielded non-bytes chunk");
      size += value.byteLength;
      hasher.update(value);
      yield value;
    }
    state.sha = hasher.digestHex();
    state.size = size;
    state.done = true;
  } finally {
    await cancelReaderBounded(reader);
    releaseReader(reader);
  }
}
export function trackPayloadStream(stream: ReadableStream<Uint8Array>, signal: AbortSignal | undefined, state: TrackState): ReadableStream<Uint8Array> {
  return streamFromAsyncGenerator(trackStreamChunks(stream.getReader(), signal, state));
}
interface ListenerItem { fn: (event: FileStoreEvent) => void; canSee?: (meta: VisibleAssetRef) => boolean }
interface DeleteBlobOptions { sha256: string; ignoreGrace: boolean }
const DISPOSE_DRAIN_MS = 500;
function waitBounded(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([promise.then(() => undefined, () => undefined), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}
async function closeCoreResources(core: StoreCore): Promise<void> {
  try { if (typeof core.backend.close === "function") await core.backend.close(); } catch { /* best-effort */ }
  try { if (!core.db.closed) core.db.close(); } catch { /* best-effort */ }
}
export class StoreCore {
  disposed = false;
  private disposePromise?: Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();
  private counter = 0;
  readonly abort = new AbortController();
  readonly blockedSha256 = new Set<string>();
  private readonly listeners = new Set<ListenerItem>();
  private readonly streamCancels = new Set<() => Promise<void>>();
  readonly host: HostApi; readonly db: HostDatabase; readonly backend: FileStoreBackend; readonly settings: ResolvedStoreSettings;
  constructor(host: HostApi, db: HostDatabase, backend: FileStoreBackend, settings: ResolvedStoreSettings) { this.host = host; this.db = db; this.backend = backend; this.settings = settings; }
  nextCounter(): number { this.counter = (this.counter + 1) % MAX_FILE_REF_COUNTER; return this.counter; }
  runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }
  registerStreamCancel(cancel: () => Promise<void>): () => void {
    this.streamCancels.add(cancel);
    return () => { this.streamCancels.delete(cancel); };
  }
  subscribe(fn: (event: FileStoreEvent) => void, canSeeMeta?: (meta: VisibleAssetRef) => boolean): () => void {
    const entry = canSeeMeta === undefined ? { fn } : { fn, canSee: canSeeMeta };
    this.listeners.add(entry);
    return () => { this.listeners.delete(entry); };
  }
  private isListenerVisible(entry: ListenerItem, meta: { kind?: string; owner?: string }, aggregate: boolean): boolean {
    return aggregate || !entry.canSee || entry.canSee({ kind: meta.kind ?? "", owner: meta.owner ?? "" });
  }
  emit(event: FileStoreEvent, meta: { kind?: string; owner?: string }): void {
    const aggregate = event.type === "swept";
    for (const entry of [...this.listeners]) {
      if (!this.isListenerVisible(entry, meta, aggregate)) continue;
      try { entry.fn(event); } catch { /* subscriber errors are isolated */ }
    }
  }
  isBlockedHash(sha256: string): boolean { return this.blockedSha256.has(sha256) || isShaBlacklisted(this.db, sha256); }
  quarantineSha(sha256: string, reason: string, options: QuarantineCallOptions): void {
    if (options.remember) this.blockedSha256.add(sha256);
    try {
      const now = this.host.now();
      const fresh = withTransaction(this.db, () => applyShaQuarantine(this.db, { sha256, reason, now, blockHash: options.blockHash }));
      for (const item of fresh) this.emit({ type: "quarantined", ref: item.id, sha256, reason: reason.slice(0, 120), at: now }, item);
    } catch (error) {
      if (options.strictDb) throw mapError(error, this);
      /* corruption path already blocks via in-memory set */
    }
  }
  private isBlobWithinGrace(mtimeMs: number, ignoreGrace: boolean): boolean {
    if (ignoreGrace) return false;
    const grace = this.settings.orphanMinAgeMs;
    return grace > 0 && Date.now() - mtimeMs < grace;
  }
  async deleteBlobIfUnreferenced(options: DeleteBlobOptions): Promise<void> {
    try {
      if (this.db.closed) return;
      if (this.db.get("SELECT sha256 FROM filestore_file WHERE sha256 = ?", [options.sha256]) !== undefined) return;
      const st = await this.backend.stat(options.sha256);
      if (!st) return;
      if (this.isBlobWithinGrace(st.mtimeMs, options.ignoreGrace)) return;
      await this.backend.delete(options.sha256);
    } catch { /* best-effort; grace/orphan reaper handles leftovers */ }
  }
  async reapOrphanBlobs(): Promise<void> {
    try {
      for (const key of await this.backend.list()) await this.deleteBlobIfUnreferenced({ sha256: key, ignoreGrace: false });
      const janitor = (this.backend as FileStoreBackend & { cleanupTemps?: (ms: number) => Promise<number> }).cleanupTemps;
      if (typeof janitor === "function") await janitor.call(this.backend, this.settings.orphanMinAgeMs).catch(() => 0);
    } catch { /* orphan housekeeping is best-effort */ }
  }
  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.abort.abort();
    const cancels = [...this.streamCancels].map((cancel) => Promise.resolve().then(cancel).catch(() => undefined));
    this.streamCancels.clear();
    this.listeners.clear();
    const settled = Promise.allSettled([...cancels, waitBounded(this.tail, DISPOSE_DRAIN_MS)]);
    this.disposePromise = settled.then(() => closeCoreResources(this));
    return this.disposePromise;
  }
}
