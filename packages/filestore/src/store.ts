// SPDX-License-Identifier: MPL-2.0
/**
 * `files.store@1` implementation (`@roost/filestore`). Frozen semantics follow ADR-0006 and R-010:
 * write-once CAS blobs, three-table index, usage-pinned kind TTL/quota, quarantine + sha256
 * anti-replay blacklist, owner/scope/refKind permission matrix and streaming I/O.
 */
import type { HostApi, HostDatabase, KindRetention } from "@roost/sdk";
import { FileStoreError, FILE_ERROR_CODES } from "@roost/sdk";
import type { ExportOptions, FileRef, FileScopeOptions, FileStat, FilesStoreConfig, FilesStoreService, FileStoreBackend, GetBytesOptions, GetOptions, GetResult, GetBytesResult, ImportOptions, ImportResult, ListOptions, PutOptions, PutResult, QuarantineOptions, ReleaseOptions, RetainOptions, StoreStats, SweepOptions, SweepResult, VerifyOptions, VerifyResult, FileStoreEvent, BackendPutResult } from "@roost/sdk";
import { assertPlainRecord, failInvalid, orDefault, resolveScopeBinding, resolveStoreSettings, type ResolvedStoreSettings } from "./config.js";
import { assertGetBytesOptions, assertGetOptions, validateExportOptions, validateImportOptions, validateListOptions, validatePutOptions, validateQuarantineOptions, validateRefArg, validateSweepOptions, validateUsageOptions, validateVerifyOptions, type ValidatedPutInput } from "./validate.js";
import { resolveAndCheckMime } from "./mime.js";
import { deleteAssetIfUnreferenced, deleteFileIfUnreferenced, ensureFileStoreSchema, getAssetById, insertFileAndAsset, isShaBlacklisted, kindAggregates, listAssetRecords, listUnreferencedCandidates, listUsagesForAsset, releaseUsageRow, retainUsageRow, shaReferenceCounts, statsSummary, touchFileAccess, withTransaction, type AssetRecord, type SweepCandidateRow } from "./db.js";
import { planSweep, type PlannedSweep } from "./retention.js";
import { bytesToStream, cancelReaderBounded, closedError, combineSignals, peekPrefix, readWithAbort, releaseReader, wrapVerifyingStream } from "./stream.js";
import { createExportStream, runImport, type ArchiveDeps, type ExportItem, type ImportedPutInput, type ImportedPutResult } from "./archive.js";
import { Sha256 } from "./sha256.js";
import { assertHost, assertKindQuota, canSee, CORRUPT_QUARANTINE, MISSING_BLOB_QUARANTINE, mapError, newFileRef, resolveBackend, StoreCore, STRICT_QUARANTINE, trackPayloadStream } from "./core.js";
const DEFAULT_IN_MEMORY_MAX_BYTES = 32 * 1024 * 1024;
const SHA256_RE = /^[0-9a-f]{64}$/;
export interface FileStoreOptions extends FilesStoreConfig { host: HostApi; backend?: FileStoreBackend; backendKind?: string }
export interface FileStore extends FilesStoreService { forScope(options: FileScopeOptions): FileStore }
interface TrackState { sha: string; size: number; done: boolean }
interface StageCommit { ref: FileRef; deduped: boolean; usagesInserted: number }
type UsageInput = ReadonlyArray<{ refKind: string; refId: string }>;
interface SweepCommitted { removedAssets: number; removedShas: string[]; freedBytes: number; now: number; deletedRows: Array<{ ref: FileRef; sha256: string; kind: string; owner: string }> }
const permError = (m: string): FileStoreError => new FileStoreError(FILE_ERROR_CODES.PERMISSION_DENIED, m);
const quarantineError = (m: string): FileStoreError => new FileStoreError(FILE_ERROR_CODES.QUARANTINED, m);
const integrityError = (m: string): FileStoreError => new FileStoreError(FILE_ERROR_CODES.INTEGRITY_ERROR, m);
const notFoundError = (m: string): FileStoreError => new FileStoreError(FILE_ERROR_CODES.NOT_FOUND, m);
const isCoreClosed = (core: StoreCore): boolean => core.disposed || Boolean(core.db.closed);
const isRecordBlocked = (core: StoreCore, record: AssetRecord): boolean => record.quarantined || core.isBlockedHash(record.sha256);
const hasConsistentHash = (track: TrackState, res: BackendPutResult): boolean => track.done && res.key === track.sha && res.size === track.size && SHA256_RE.test(res.key);
const isUnknownKindRejected = (s: ResolvedStoreSettings, kind: string): boolean => !s.isKnownKind(kind) && s.unknownKindPolicy === "reject";
const isKindAllowedForPut = (input: { settings: ResolvedStoreSettings; isRoot: boolean; kind: string }): boolean => input.isRoot || input.settings.allowedKinds === undefined || input.settings.allowedKinds.includes(input.kind);
const isScopeMismatch = (input: { settings: ResolvedStoreSettings; isRoot: boolean; scopeId?: string }): boolean => !input.isRoot && input.settings.scopeId !== undefined && input.scopeId !== undefined && input.scopeId !== input.settings.scopeId;
function assertPutKindAndScope(input: { settings: ResolvedStoreSettings; isRoot: boolean; kind: string; scopeId?: string }): void {
  if (isUnknownKindRejected(input.settings, input.kind)) failInvalid("filestore: unknown kind rejected by unknownKindPolicy");
  if (!isKindAllowedForPut(input)) throw permError("filestore: put kind is not in allowedKinds");
  if (isScopeMismatch(input)) throw permError("filestore: cannot put into a different scopeId");
}
function assertBackendPutOk(track: TrackState, res: BackendPutResult): void {
  if (!hasConsistentHash(track, res)) throw integrityError("filestore: backend returned hash/size inconsistent with streamed payload");
  if (!res.committed) throw quarantineError("filestore: content is blacklisted and rejected");
}
function assertTxInsertAllowed(core: StoreCore, sha256: string): void {
  if (core.disposed) throw closedError();
  if (core.isBlockedHash(sha256)) throw quarantineError("filestore: content is blacklisted");
}
async function stageCleanupFailed(input: { core: StoreCore; key: string; remove: boolean }): Promise<void> {
  if (input.remove && SHA256_RE.test(input.key)) await input.core.deleteBlobIfUnreferenced({ sha256: input.key, ignoreGrace: true });
}
async function cancelStageStreams(streams: { backend?: ReadableStream<Uint8Array>; peek?: ReadableStream<Uint8Array> }): Promise<void> {
  if (streams.backend) { await streams.backend.cancel().catch(() => undefined); return; }
  if (streams.peek) await streams.peek.cancel().catch(() => undefined);
}
const isIntegrityFailure = (e: unknown): boolean => e instanceof FileStoreError && e.code === FILE_ERROR_CODES.INTEGRITY_ERROR;
async function openBackendPayload(core: StoreCore, sha256: string, signal?: AbortSignal): Promise<{ stream: ReadableStream<Uint8Array>; size: number } | undefined> {
  try { return await core.backend.get(sha256, { signal }); }
  catch (error) { if (isIntegrityFailure(error)) core.quarantineSha(sha256, "blob-header-invalid", CORRUPT_QUARANTINE); throw error; }
}
async function failMissingOpened(core: StoreCore, sha256: string): Promise<never> {
  core.quarantineSha(sha256, "missing-blob", MISSING_BLOB_QUARANTINE);
  throw notFoundError("filestore: underlying blob is missing (asset marked quarantined)");
}
async function failSizeMismatchOpened(core: StoreCore, record: AssetRecord, stream: ReadableStream<Uint8Array>): Promise<never> {
  await stream.cancel().catch(() => undefined);
  core.quarantineSha(record.sha256, "integrity-mismatch", CORRUPT_QUARANTINE);
  throw integrityError("filestore: backend size differs from metadata index");
}
function writeChunkAt(out: Uint8Array, offset: number, chunk: Uint8Array): number {
  if (offset + chunk.byteLength > out.byteLength) throw integrityError("filestore: stream exceeded expected byte count");
  out.set(chunk, offset);
  return offset + chunk.byteLength;
}
async function fillExactBuffer(input: { stream: ReadableStream<Uint8Array>; size: number; signal?: AbortSignal }): Promise<Uint8Array> {
  const out = new Uint8Array(input.size), reader = input.stream.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await readWithAbort(reader, input.signal);
      if (done) break;
      offset = writeChunkAt(out, offset, value);
    }
    if (offset !== out.byteLength) throw integrityError("filestore: stream ended before expected byte count");
    return out;
  } catch (error) { await cancelReaderBounded(reader, error); throw error; }
  finally { releaseReader(reader); }
}
async function computeStreamDigest(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<{ sha: string; bytes: number }> {
  const reader = stream.getReader();
  try {
    const hasher = new Sha256();
    let bytes = 0;
    for (;;) {
      const { done, value } = await readWithAbort(reader, signal);
      if (done) break;
      bytes += value.byteLength;
      hasher.update(value);
    }
    return { sha: hasher.digestHex(), bytes };
  } finally { await cancelReaderBounded(reader); releaseReader(reader); }
}
const isRefKindDenied = (settings: ResolvedStoreSettings, isRoot: boolean, refKind: string): boolean => !isRoot && settings.allowedRefKinds !== undefined && !settings.allowedRefKinds.includes(refKind);
const isSweepKindDenied = (input: { settings: ResolvedStoreSettings; isRoot: boolean; kind?: string }): boolean => !input.isRoot && input.kind !== undefined && input.settings.allowedKinds !== undefined && !input.settings.allowedKinds.includes(input.kind);
const deleteSelectedAssetsTx = (db: HostDatabase, selected: readonly SweepCandidateRow[]): SweepCandidateRow[] => selected.map((row) => ({ row, removed: deleteAssetIfUnreferenced(db, row.id) })).filter((a) => a.removed).map((a) => a.row);
function removeUnreferencedFilesTx(db: HostDatabase, removedRows: readonly SweepCandidateRow[], selected: readonly SweepCandidateRow[]): { removedShas: string[]; freedBytes: number } {
  const sizes = new Map(selected.map((r) => [r.sha256, r.size] as const)), shas = [...new Set(removedRows.map((r) => r.sha256))];
  const done = shas.map((sha) => ({ sha, removed: deleteFileIfUnreferenced(db, sha), bytes: sizes.get(sha) ?? 0 })).filter((x) => x.removed);
  return { removedShas: done.map((x) => x.sha), freedBytes: done.reduce((sum, x) => sum + x.bytes, 0) };
}
function executeSweepTx(core: StoreCore, planFor: () => PlannedSweep): SweepCommitted {
  return withTransaction(core.db, () => {
    const plan = planFor(), removedRows = deleteSelectedAssetsTx(core.db, plan.selected), files = removeUnreferencedFilesTx(core.db, removedRows, plan.selected);
    return {
      removedAssets: removedRows.length, removedShas: files.removedShas, freedBytes: files.freedBytes, now: core.host.now(),
      deletedRows: removedRows.map((r) => ({ ref: r.id, sha256: r.sha256, kind: r.kind, owner: r.owner })),
    };
  });
}
function finishSweep(core: StoreCore, committed: SweepCommitted): SweepResult {
  committed.deletedRows.forEach((item) => core.emit({ type: "deleted", ref: item.ref, sha256: item.sha256, kind: item.kind, at: committed.now }, item));
  const result = { removedFiles: committed.removedShas.length, removedAssets: committed.removedAssets, freedBytes: committed.freedBytes };
  core.emit({ type: "swept", ...result, at: committed.now }, {});
  return result;
}
class FileStoreImpl implements FileStore {
  private viewClosed = false;
  private readonly viewUnsubs = new Set<() => void>();
  private readonly core: StoreCore;
  private readonly settings: ResolvedStoreSettings;
  private readonly isRoot: boolean;
  constructor(core: StoreCore, settings: ResolvedStoreSettings, isRoot: boolean) { this.core = core; this.settings = settings; this.isRoot = isRoot; }
  private ensureUsable(): void { if (this.viewClosed || isCoreClosed(this.core)) throw closedError(); }
  private async guard<T>(fn: () => Promise<T> | T): Promise<T> {
    try { return await fn(); } catch (error) { throw mapError(error, this.core); }
  }
  forScope(options: FileScopeOptions): FileStore {
    this.ensureUsable();
    return new FileStoreImpl(this.core, resolveScopeBinding(this.settings, options, this.isRoot), false);
  }
  private getAssetChecked(ref: unknown, allowQuarantined: boolean): AssetRecord {
    this.ensureUsable();
    const record = getAssetById(this.core.db, validateRefArg(ref));
    if (!record) throw notFoundError("filestore: file ref not found");
    if (!canSee({ settings: this.settings, isRoot: this.isRoot, item: record })) throw permError("filestore: permission denied for this asset");
    if (allowQuarantined) return record;
    if (isRecordBlocked(this.core, record)) throw quarantineError("filestore: asset is quarantined or its content is blacklisted");
    return record;
  }
  async put(options: PutOptions): Promise<PutResult> {
    this.ensureUsable();
    const input = validatePutOptions(options, this.settings.maxMetaBytes);
    return this.core.runExclusive(() => this.guard(() => this.putExclusive(input)));
  }
  private async putExclusive(input: ValidatedPutInput): Promise<PutResult> {
    this.ensureUsable();
    assertPutKindAndScope({ settings: this.settings, isRoot: this.isRoot, kind: input.kind, scopeId: input.scopeId });
    const policy = this.settings.policyFor(input.kind);
    assertKindQuota({ db: this.core.db, kind: input.kind, policy, incomingBytes: input.bytes ? input.bytes.byteLength : 0 });
    const out = await this.stageAndInsert(input, policy);
    return { ref: out.ref, deduped: out.deduped };
  }
  private async stageAndInsert(input: ValidatedPutInput, policy: KindRetention, usages: UsageInput = []): Promise<StageCommit> {
    const combined = combineSignals([input.signal, this.core.abort.signal]);
    const signal = combined.signal!;
    const source = input.bytes ? bytesToStream(input.bytes) : input.stream!;
    const track: TrackState = { sha: "", size: 0, done: false };
    let backendStream: ReadableStream<Uint8Array> | undefined, peekStream: ReadableStream<Uint8Array> | undefined, key = "";
    let removeOnFail = false;
    try {
      const peek = await peekPrefix(source, signal);
      peekStream = peek.stream;
      const contentType = resolveAndCheckMime({ prefix: peek.prefix, contentType: input.contentType, allowActiveContent: this.settings.allowActiveContent });
      backendStream = trackPayloadStream(peek.stream, signal, track);
      const accept = (k: string) => !this.core.disposed && !this.core.blockedSha256.has(k) && !isShaBlacklisted(this.core.db, k);
      const bRes = await this.core.backend.put(backendStream, { maxBytes: policy.maxFileBytes, expectedSha256: input.expectedSha256, signal, accept });
      key = bRes.key; removeOnFail = bRes.committed && !bRes.deduped;
      assertBackendPutOk(track, bRes);
      const now = this.core.host.now();
      const out = withTransaction(this.core.db, () => {
        assertTxInsertAllowed(this.core, key);
        assertKindQuota({ db: this.core.db, kind: input.kind, policy, incomingBytes: bRes.size });
        const id = newFileRef({ host: this.core.host, sha256: key, counter: this.core.nextCounter() });
        const scopeId = orDefault(input.scopeId, this.settings.scopeId);
        const deduped = insertFileAndAsset(this.core.db, { id, kind: input.kind, filename: input.filename, contentType, sha256: key, size: bRes.size, owner: this.settings.owner, scopeId, metaJson: input.metaJson, now });
        const usagesInserted = usages.reduce((n, u) => n + (retainUsageRow(this.core.db, { owner: this.settings.owner, refKind: u.refKind, refId: u.refId, assetId: id, now }) > 0 ? 1 : 0), 0);
        return { ref: id, deduped, usagesInserted };
      });
      this.core.emit({ type: "created", ref: out.ref, sha256: key, kind: input.kind, at: now }, { kind: input.kind, owner: this.settings.owner });
      return out;
    } catch (error) { await stageCleanupFailed({ core: this.core, key, remove: removeOnFail }); throw error; }
    finally { await cancelStageStreams({ backend: backendStream, peek: peekStream }); combined.cleanup(); }
  }
  private async prepareVerifiedStream(record: AssetRecord, signal?: AbortSignal, onSettled?: () => void): Promise<ReadableStream<Uint8Array>> {
    const opened = await openBackendPayload(this.core, record.sha256, signal);
    if (!opened) { onSettled?.(); return failMissingOpened(this.core, record.sha256); }
    if (opened.size !== record.size) { onSettled?.(); return failSizeMismatchOpened(this.core, record, opened.stream); }
    const onCorrupt = () => this.core.quarantineSha(record.sha256, "integrity-mismatch", CORRUPT_QUARANTINE);
    return wrapVerifyingStream({ stream: opened.stream, expectedSize: record.size, expectedSha256: record.sha256, signal, onCorrupt, onSettled,
      isClosed: () => this.viewClosed || isCoreClosed(this.core), onRegisterCancel: (cancel) => this.core.registerStreamCancel(cancel) });
  }
  private async openVerifiedStreamFor(record: AssetRecord, callerSignal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const combined = combineSignals([callerSignal, this.core.abort.signal]);
    try { return await this.prepareVerifiedStream(record, combined.signal, () => combined.cleanup()); }
    catch (error) { combined.cleanup(); throw mapError(error, this.core); }
  }
  async get(ref: FileRef, options?: GetOptions): Promise<GetResult> {
    this.ensureUsable();
    const opts = assertGetOptions(options);
    return this.guard(async () => {
      const record = this.getAssetChecked(ref, false);
      touchFileAccess(this.core.db, record.sha256, this.core.host.now());
      const stream = await this.openVerifiedStreamFor(record, opts.signal);
      return { stream, contentType: record.contentType, size: record.size, sha256: record.sha256, filename: record.filename };
    });
  }
  async getBytes(ref: FileRef, options?: GetBytesOptions): Promise<GetBytesResult> {
    this.ensureUsable();
    const opts = assertGetBytesOptions(options);
    const result = await this.get(ref, { signal: opts.signal });
    if (result.size > orDefault(opts.maxBytes, DEFAULT_IN_MEMORY_MAX_BYTES)) return cancelOversizedBytes(result.stream);
    return this.guard(async () => {
      const bytes = await fillExactBuffer({ stream: result.stream, size: result.size, signal: opts.signal });
      return { bytes, contentType: result.contentType, size: result.size, sha256: result.sha256, filename: result.filename };
    });
  }
  async stat(ref: FileRef): Promise<FileStat> {
    return this.guard(() => {
      const r = this.getAssetChecked(ref, true);
      return { kind: r.kind, filename: r.filename, contentType: r.contentType, size: r.size, sha256: r.sha256, createdAt: r.createdAt, lastAccessAt: r.lastAccessAt, usageCount: r.usageCount, meta: r.meta, quarantined: r.quarantined };
    });
  }
  async list(options?: ListOptions): Promise<FileRef[]> {
    this.ensureUsable();
    const opts = validateListOptions(options);
    return this.guard(() => listAssetRecords(this.core.db, {
      kind: opts.kind, olderThan: opts.olderThan, limit: opts.limit,
      visibleOwner: this.isRoot ? undefined : this.settings.owner, allowedKinds: this.isRoot ? undefined : this.settings.allowedKinds,
    }).map((row) => row.id));
  }
  async retain(options: RetainOptions): Promise<void> {
    this.ensureUsable();
    const input = validateUsageOptions(options);
    return this.guard(() => {
      if (isRefKindDenied(this.settings, this.isRoot, input.refKind)) throw permError("filestore: refKind is not permitted for this handle");
      this.getAssetChecked(input.ref, false);
      retainUsageRow(this.core.db, { owner: this.settings.owner, refKind: input.refKind, refId: input.refId, assetId: input.ref, now: this.core.host.now() });
    });
  }
  async release(options: ReleaseOptions): Promise<void> {
    this.ensureUsable();
    const input = validateUsageOptions(options);
    return this.guard(() => {
      if (isRefKindDenied(this.settings, this.isRoot, input.refKind)) throw permError("filestore: refKind is not permitted for this handle");
      releaseUsageRow(this.core.db, { owner: this.settings.owner, refKind: input.refKind, refId: input.refId, assetId: input.ref });
    });
  }
  async quarantine(options: QuarantineOptions): Promise<void> {
    this.ensureUsable();
    const input = validateQuarantineOptions(options);
    return this.guard(() => {
      if (!this.settings.allowQuarantine) throw permError("filestore: quarantine is not allowed for this handle");
      const record = this.getAssetChecked(input.ref, true);
      this.core.quarantineSha(record.sha256, input.reason, STRICT_QUARANTINE);
    });
  }
  async sweep(options?: SweepOptions): Promise<SweepResult> {
    this.ensureUsable();
    const opts = validateSweepOptions(options);
    if (!this.settings.allowSweep) throw permError("filestore: sweep is not allowed for this handle");
    return this.core.runExclusive(() => this.guard(() => this.sweepExclusive(opts)));
  }
  private planCurrentSweep(kind: string | undefined): PlannedSweep {
    const owner = this.isRoot ? undefined : this.settings.owner;
    const raw = listUnreferencedCandidates(this.core.db, { kind, owner });
    const allowed = this.settings.allowedKinds;
    const candidates = this.isRoot || allowed === undefined ? raw : raw.filter((row) => allowed.includes(row.kind));
    return planSweep({ candidates, kindTotals: kindAggregates(this.core.db, undefined, owner), shaRefCounts: shaReferenceCounts(this.core.db), policyFor: this.settings.policyFor, now: this.core.host.now() });
  }
  private async sweepExclusive(opts: { kind?: string; dryRun: boolean }): Promise<SweepResult> {
    this.ensureUsable();
    if (isSweepKindDenied({ settings: this.settings, isRoot: this.isRoot, kind: opts.kind })) throw permError("filestore: sweep kind is outside allowedKinds");
    if (opts.dryRun) { const p = this.planCurrentSweep(opts.kind); return { removedFiles: p.removedFiles, removedAssets: p.removedAssets, freedBytes: p.freedBytes }; }
    const committed = executeSweepTx(this.core, () => this.planCurrentSweep(opts.kind));
    await Promise.all(committed.removedShas.map((sha) => this.core.deleteBlobIfUnreferenced({ sha256: sha, ignoreGrace: false })));
    if (this.isRoot) await this.core.reapOrphanBlobs();
    return finishSweep(this.core, committed);
  }
  async stats(): Promise<StoreStats> {
    this.ensureUsable();
    return this.guard(() => ({ ...statsSummary(this.core.db), perKind: kindAggregates(this.core.db) }));
  }
  async verify(options: VerifyOptions): Promise<VerifyResult> {
    this.ensureUsable();
    const opts = validateVerifyOptions(options);
    return this.guard(async () => {
      const record = this.getAssetChecked(opts.ref, true);
      const opened = await openBackendPayload(this.core, record.sha256, opts.signal);
      if (!opened) { this.core.quarantineSha(record.sha256, "missing-blob", MISSING_BLOB_QUARANTINE); return { ok: false, expectedSha256: record.sha256, actualSha256: "" }; }
      const { sha: actualSha256, bytes } = await computeStreamDigest(opened.stream, opts.signal);
      const ok = bytes === record.size && opened.size === record.size && actualSha256 === record.sha256;
      if (!ok) this.core.quarantineSha(record.sha256, "integrity-mismatch", CORRUPT_QUARANTINE);
      return { ok, expectedSha256: record.sha256, actualSha256 };
    });
  }
  private async importEntry(input: ImportedPutInput): Promise<ImportedPutResult> {
    this.ensureUsable();
    return this.core.runExclusive(() => this.guard(() => this.importEntryExclusive(input)));
  }
  private async importEntryExclusive(input: ImportedPutInput): Promise<ImportedPutResult> {
    this.ensureUsable();
    assertPutKindAndScope({ settings: this.settings, isRoot: this.isRoot, kind: input.kind, scopeId: undefined });
    const usages = input.preserveUsages ? input.usages : [];
    for (const u of usages) if (isRefKindDenied(this.settings, this.isRoot, u.refKind)) throw permError("filestore: refKind is not permitted for this handle");
    const validated = validatePutOptions({ kind: input.kind, stream: input.stream, filename: input.filename, contentType: input.contentType, meta: input.meta, expectedSha256: input.expectedSha256, signal: input.signal }, this.settings.maxMetaBytes);
    const policy = this.settings.policyFor(input.kind);
    assertKindQuota({ db: this.core.db, kind: input.kind, policy, incomingBytes: 0 });
    const out = await this.stageAndInsert(validated, policy, usages);
    return { ref: out.ref, importedUsages: out.usagesInserted };
  }
  private exportUsagesFor(assetId: FileRef) {
    return this.isRoot ? listUsagesForAsset(this.core.db, assetId) : listUsagesForAsset(this.core.db, assetId, { owner: this.settings.owner, allowedRefKinds: this.settings.allowedRefKinds });
  }
  private archiveDeps(): ArchiveDeps {
    return {
      now: () => this.core.host.now(), maxMetaBytes: this.settings.maxMetaBytes,
      fetchVisiblePage: ({ kind, after, limit }) => listAssetRecords(this.core.db, { kind, after, limit, visibleOwner: this.isRoot ? undefined : this.settings.owner, allowedKinds: this.isRoot ? undefined : this.settings.allowedKinds })
        .map((row): ExportItem => ({ ref: row.id, kind: row.kind, filename: row.filename, contentType: row.contentType, sha256: row.sha256, size: row.size, createdAt: row.createdAt, meta: row.meta, usages: this.exportUsagesFor(row.id) })),
      openRecordStream: async (ref, signal) => this.openVerifiedStreamFor(this.getAssetChecked(ref, false), signal),
      putImported: async (input) => this.importEntry(input),
      isClosed: () => this.viewClosed || isCoreClosed(this.core),
    };
  }
  async export(options?: ExportOptions): Promise<ReadableStream<Uint8Array>> {
    this.ensureUsable();
    const opts = validateExportOptions(options);
    const combined = combineSignals([opts.signal, this.core.abort.signal]);
    return createExportStream(this.archiveDeps(), { kind: opts.kind, limit: opts.limit, signal: combined.signal }, () => combined.cleanup());
  }
  async import(source: ReadableStream<Uint8Array>, options?: ImportOptions): Promise<ImportResult> {
    this.ensureUsable();
    const opts = validateImportOptions(options);
    if (!source || typeof source.getReader !== "function") failInvalid("filestore: import source must be a ReadableStream");
    const combined = combineSignals([opts.signal, this.core.abort.signal]);
    try { return await runImport(this.archiveDeps(), source, { preserveUsages: opts.preserveUsages, signal: combined.signal }); }
    finally { combined.cleanup(); }
  }
  async onFileEvent(handler: (event: FileStoreEvent) => void): Promise<() => void> {
    this.ensureUsable();
    if (typeof handler !== "function") failInvalid("filestore: onFileEvent handler must be a function");
    const unsub = this.core.subscribe(handler, this.isRoot ? undefined : (meta) => canSee({ settings: this.settings, isRoot: false, item: { kind: meta.kind ?? "", owner: meta.owner ?? "" } }));
    const wrapped = () => { this.viewUnsubs.delete(wrapped); unsub(); }; this.viewUnsubs.add(wrapped);
    return wrapped;
  }
  dispose(): Promise<void> {
    if (this.isRoot) return this.core.dispose();
    if (this.viewClosed) return Promise.resolve();
    this.viewClosed = true; for (const unsub of [...this.viewUnsubs]) { try { unsub(); } catch { /* continue */ } }
    this.viewUnsubs.clear();
    return Promise.resolve();
  }
}
async function cancelOversizedBytes(stream: ReadableStream<Uint8Array>): Promise<never> {
  await stream.cancel().catch(() => undefined);
  throw new FileStoreError(FILE_ERROR_CODES.QUOTA_EXCEEDED, "filestore: asset exceeds maxBytes for in-memory read");
}
export function createFileStore(options: FileStoreOptions): FileStore {
  const record = assertPlainRecord(options, "options");
  assertHost(record.host);
  const host = record.host as HostApi;
  const settings = resolveStoreSettings(record, ["host", "backend", "backendKind"]);
  const backend = resolveBackend(record, host);
  let db: HostDatabase | undefined;
  try {
    db = host.sql.open(settings.dbFile);
    ensureFileStoreSchema(db, settings.busyTimeoutMs);
  } catch (error) {
    try { db?.close(); } catch { /* preserve open error */ }
    throw mapError(error, undefined, "filestore: failed to open or initialize database (schema conflict or I/O error)");
  }
  return new FileStoreImpl(new StoreCore(host, db, backend, settings), settings, true);
}
