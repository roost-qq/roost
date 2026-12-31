// SPDX-License-Identifier: MPL-2.0
/** Per-call option validation and `meta` serialization (ADR-0006 / R-010). Reserved fields fail 002. */
import { isFileRef } from "@roost/sdk";
import type { FileRef, FileMeta } from "@roost/sdk";
import { assertAllowedKeys, assertPlainRecord, assignOptional, failInvalid, nonNegInt, posInt, validateKindName, validateRefId, validateRefKind, validateScopeId, } from "./config.js";
const PUT_KEYS = ["kind", "bytes", "stream", "filename", "contentType", "meta", "codec", "encrypt", "versionOf", "scopeId", "expectedSha256", "signal"] as const;
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_STRIP_RE = /[\x00-\x1f\x7f-\x9f]/g;
const CONTENT_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_LIST_LIMIT = 100_000;
const RESERVED_NAMES = new Set(["con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"]);
const isObjectLike = (v: unknown): boolean => typeof v === "object" && v !== null;
const isSignal = (v: unknown): boolean => isObjectLike(v) && typeof (v as AbortSignal).aborted === "boolean";
function checkSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined;
  if (!isSignal(value)) failInvalid("filestore: signal must be a valid AbortSignal");
  return value as AbortSignal;
}
export function validateRefArg(ref: unknown): FileRef {
  if (!isFileRef(ref)) failInvalid("filestore: ref must be an opaque FileRef (fil_<32 hex>)");
  return ref;
}
const FILENAME_BAD_RULES: ReadonlyArray<(n: string) => boolean> = [
  (n) => n.length === 0, (n) => n.length > 255, (n) => /[/\\]/.test(n), (n) => n.includes(".."),
  (n) => n.startsWith("."), (n) => n.endsWith("."), (n) => n.endsWith(" "), (n) => /^[A-Za-z]:/.test(n), (n) => CONTROL_RE.test(n),
];
const isUnsafeFilenameShape = (name: unknown): boolean =>
  typeof name !== "string" || FILENAME_BAD_RULES.some((rule) => rule(name as string));
export function validateFilename(filename: unknown): string | undefined {
  if (filename === undefined) return undefined;
  if (isUnsafeFilenameShape(filename)) failInvalid("filestore: filename is not a safe display name (no paths, control chars or device names)");
  if (RESERVED_NAMES.has((filename as string).split(".")[0]!.toLowerCase())) failInvalid("filestore: filename uses a reserved device name");
  return filename as string;
}
export function validateContentType(contentType: unknown): string | undefined {
  if (contentType === undefined) return undefined;
  if (typeof contentType !== "string") failInvalid("filestore: contentType must be a string");
  const bad = contentType.trim().toLowerCase() !== contentType || !CONTENT_TYPE_RE.test(contentType) || contentType.length > 128;
  if (bad) failInvalid("filestore: contentType must be a bare lowercase type/subtype without parameters");
  return contentType;
}
const isJsonLeaf = (v: unknown): boolean => v === null || typeof v === "string" || typeof v === "boolean";
function canonicalNumber(value: number): number {
  if (!Number.isFinite(value)) failInvalid("filestore: meta numbers must be finite");
  return value;
}
function canonicalObject(obj: Record<string, unknown>, seen: Set<object>): Record<string, unknown> {
  assertPlainRecord(obj, "meta entry");
  const entries = Object.entries(obj).map(([key, item]) => {
    if (item === undefined) failInvalid("filestore: meta values must be JSON values (no undefined)");
    return [key, canonicalJsonValue(item, seen)] as const;
  });
  return Object.fromEntries(entries);
}
function canonicalJsonValue(value: unknown, seen: Set<object>): unknown {
  if (isJsonLeaf(value)) return value;
  if (typeof value === "number") return canonicalNumber(value);
  if (!isObjectLike(value)) failInvalid("filestore: meta must contain only JSON-serializable values");
  const obj = value as object;
  if (seen.has(obj)) failInvalid("filestore: meta must not contain circular references");
  seen.add(obj);
  try {
    return Array.isArray(obj) ? obj.map((item) => canonicalJsonValue(item, seen)) : canonicalObject(obj as Record<string, unknown>, seen);
  } finally {
    seen.delete(obj);
  }
}
export function serializeMeta(meta: unknown, maxMetaBytes: number): { json: string | null; value?: FileMeta } {
  if (meta === undefined) return { json: null };
  assertPlainRecord(meta, "meta");
  const value = canonicalJsonValue(meta, new Set()) as FileMeta;
  const json = JSON.stringify(value);
  if (new TextEncoder().encode(json).byteLength > maxMetaBytes) failInvalid("filestore: meta exceeds maxMetaBytes");
  return { json, value };
}
export interface ValidatedPutInput {
  kind: string; bytes?: Uint8Array; stream?: ReadableStream<Uint8Array>; filename?: string; contentType?: string; meta?: FileMeta; metaJson: string | null; scopeId?: string; expectedSha256?: string; signal?: AbortSignal;
}
const isReadableStream = (v: unknown): boolean => isObjectLike(v) && typeof (v as ReadableStream<Uint8Array>).getReader === "function";
const hasExactSource = (r: Record<string, unknown>): boolean => (r.bytes !== undefined) !== (r.stream !== undefined);
const isValidCodecField = (v: unknown): boolean => v === undefined || v === "raw";
const isValidEncryptField = (v: unknown): boolean => v === undefined || v === false;
function validatePutSources(r: Record<string, unknown>, out: ValidatedPutInput): void {
  if (!hasExactSource(r)) failInvalid("filestore: put requires exactly one of bytes or stream");
  if (r.bytes !== undefined) {
    if (!(r.bytes instanceof Uint8Array)) failInvalid("filestore: put bytes must be a Uint8Array");
  }
  if (r.stream !== undefined && !isReadableStream(r.stream)) failInvalid("filestore: put stream must be a Web ReadableStream");
  assignOptional(out, "bytes", r.bytes);
  assignOptional(out, "stream", r.stream);
}
function validatePutReserved(r: Record<string, unknown>, out: ValidatedPutInput): void {
  if (!isValidCodecField(r.codec)) failInvalid('filestore: codec is reserved; only "raw" is implemented');
  if (!isValidEncryptField(r.encrypt)) failInvalid("filestore: encryption is reserved and only undefined/false is allowed");
  if (r.versionOf !== undefined) failInvalid("filestore: versionOf version chains are reserved and not implemented");
}
export function validatePutOptions(raw: unknown, maxMetaBytes: number): ValidatedPutInput {
  const r = assertPlainRecord(raw, "put options");
  assertAllowedKeys(r, PUT_KEYS, "put options");
  const meta = serializeMeta(r.meta, maxMetaBytes);
  const out: ValidatedPutInput = { kind: validateKindName(r.kind), metaJson: meta.json };
  validatePutSources(r, out);
  validatePutReserved(r, out);
  if (r.expectedSha256 !== undefined) out.expectedSha256 = validateHexSha(r.expectedSha256);
  assignOptional(out, "filename", validateFilename(r.filename));
  assignOptional(out, "contentType", validateContentType(r.contentType));
  assignOptional(out, "meta", meta.value);
  assignOptional(out, "scopeId", r.scopeId === undefined ? undefined : validateScopeId(r.scopeId));
  assignOptional(out, "signal", checkSignal(r.signal));
  return out;
}
export function validateHexSha(value: unknown): string {
  if (typeof value !== "string" || !SHA256_RE.test(value)) failInvalid("filestore: sha256 value must be 64 lowercase hex characters");
  return value;
}
function listLimit(value: unknown): number {
  const limit = posInt({ value, label: "limit" });
  if (limit > MAX_LIST_LIMIT) failInvalid(`filestore: limit must be at most ${MAX_LIST_LIMIT}`);
  return limit;
}
export function validateListOptions(raw: unknown): { kind?: string; olderThan?: number; limit?: number } {
  if (raw === undefined) return {};
  const r = assertPlainRecord(raw, "list options");
  assertAllowedKeys(r, ["kind", "olderThan", "limit", "meta"], "list options");
  if (r.meta !== undefined) failInvalid("filestore: list meta filter is reserved and not supported");
  const out: { kind?: string; olderThan?: number; limit?: number } = {};
  assignOptional(out, "kind", r.kind === undefined ? undefined : validateKindName(r.kind));
  assignOptional(out, "olderThan", r.olderThan === undefined ? undefined : nonNegInt({ value: r.olderThan, label: "olderThan" }));
  assignOptional(out, "limit", r.limit === undefined ? undefined : listLimit(r.limit));
  return out;
}
export function validateUsageOptions(raw: unknown): { ref: FileRef; refKind: string; refId: string } {
  const r = assertPlainRecord(raw, "usage options");
  assertAllowedKeys(r, ["ref", "refKind", "refId"], "usage options");
  return { ref: validateRefArg(r.ref), refKind: validateRefKind(r.refKind), refId: validateRefId(r.refId) };
}
export function validateQuarantineOptions(raw: unknown): { ref: FileRef; reason: string } {
  const r = assertPlainRecord(raw, "quarantine options");
  assertAllowedKeys(r, ["ref", "reason"], "quarantine options");
  const ref = validateRefArg(r.ref);
  if (!isReasonString(r.reason)) failInvalid("filestore: quarantine reason must be a 1-512 char string");
  const reason = (r.reason as string).replace(CONTROL_STRIP_RE, " ").trim();
  if (!reason) failInvalid("filestore: quarantine reason must contain non-control characters");
  return { ref, reason };
}
const isReasonString = (s: unknown): boolean => typeof s === "string" && s.length > 0 && s.length <= 512;
export function validateSweepOptions(raw: unknown): { kind?: string; dryRun: boolean } {
  if (raw === undefined) return { dryRun: false };
  const r = assertPlainRecord(raw, "sweep options");
  assertAllowedKeys(r, ["kind", "dryRun"], "sweep options");
  if (r.dryRun !== undefined && typeof r.dryRun !== "boolean") failInvalid("filestore: dryRun must be a boolean");
  const out: { kind?: string; dryRun: boolean } = { dryRun: r.dryRun === true };
  assignOptional(out, "kind", r.kind === undefined ? undefined : validateKindName(r.kind));
  return out;
}
export function validateVerifyOptions(raw: unknown): { ref: FileRef; signal?: AbortSignal } {
  const r = assertPlainRecord(raw, "verify options");
  assertAllowedKeys(r, ["ref", "signal"], "verify options");
  const out: { ref: FileRef; signal?: AbortSignal } = { ref: validateRefArg(r.ref) };
  assignOptional(out, "signal", checkSignal(r.signal));
  return out;
}
export function validateExportOptions(raw: unknown): { kind?: string; limit?: number; signal?: AbortSignal } {
  if (raw === undefined) return {};
  const r = assertPlainRecord(raw, "export options");
  assertAllowedKeys(r, ["kind", "limit", "signal"], "export options");
  const out: { kind?: string; limit?: number; signal?: AbortSignal } = {};
  assignOptional(out, "kind", r.kind === undefined ? undefined : validateKindName(r.kind));
  assignOptional(out, "limit", r.limit === undefined ? undefined : listLimit(r.limit));
  assignOptional(out, "signal", checkSignal(r.signal));
  return out;
}
export function validateImportOptions(raw: unknown): { preserveUsages: boolean; signal?: AbortSignal } {
  if (raw === undefined) return { preserveUsages: true };
  const r = assertPlainRecord(raw, "import options");
  assertAllowedKeys(r, ["preserveUsages", "signal"], "import options");
  if (r.preserveUsages !== undefined && typeof r.preserveUsages !== "boolean") failInvalid("filestore: preserveUsages must be a boolean");
  const out: { preserveUsages: boolean; signal?: AbortSignal } = { preserveUsages: r.preserveUsages !== false };
  assignOptional(out, "signal", checkSignal(r.signal));
  return out;
}
export function assertGetOptions(raw: unknown): { signal?: AbortSignal } {
  if (raw === undefined) return {};
  const r = assertPlainRecord(raw, "get options");
  assertAllowedKeys(r, ["signal"], "get options");
  const out: { signal?: AbortSignal } = {};
  assignOptional(out, "signal", checkSignal(r.signal));
  return out;
}
export function assertGetBytesOptions(raw: unknown): { maxBytes?: number; signal?: AbortSignal } {
  if (raw === undefined) return {};
  const r = assertPlainRecord(raw, "getBytes options");
  assertAllowedKeys(r, ["maxBytes", "signal"], "getBytes options");
  const out: { maxBytes?: number; signal?: AbortSignal } = {};
  assignOptional(out, "maxBytes", r.maxBytes === undefined ? undefined : posInt({ value: r.maxBytes, label: "maxBytes" }));
  assignOptional(out, "signal", checkSignal(r.signal));
  return out;
}
