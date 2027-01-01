// SPDX-License-Identifier: MPL-2.0
/** Configuration, kind policy and scope validation (ADR-0006 / R-010). Prototype-less policy maps. */
import { decodeScopeId, FileStoreError, FILE_ERROR_CODES, KNOWN_KINDS } from "@roost/sdk";
import type { FileScopeOptions, KindRetention, FilesStoreConfig } from "@roost/sdk";
const KIND_NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;
const REF_KIND_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const POLICY_KEYS = ["ttlMs", "maxBytes", "maxFileBytes", "maxEntries", "retentionPolicy"] as const;
export const STORE_CONFIG_KEYS = [
  "dbFile", "busyTimeoutMs", "owner", "scopeId", "allowedKinds", "allowedRefKinds", "allowQuarantine", "allowSweep", "defaultKindPolicy", "kinds", "unknownKindPolicy", "allowActiveContent", "maxMetaBytes", "orphanMinAgeMs",
] as const;
export const DEFAULT_KIND_POLICIES: Readonly<Record<string, KindRetention>> = (() => {
  const base: Record<string, KindRetention> = {
    "inbound-attachment": { ttlMs: 604_800_000, maxBytes: 536_870_912, maxFileBytes: 20_971_520, maxEntries: 10_000 },
    image: { ttlMs: 2_592_000_000, maxBytes: 536_870_912, maxFileBytes: 20_971_520, maxEntries: 10_000 },
    sticker: { ttlMs: 0, maxBytes: 268_435_456, maxFileBytes: 5_242_880, maxEntries: 10_000 },
    audio: { ttlMs: 2_592_000_000, maxBytes: 536_870_912, maxFileBytes: 52_428_800, maxEntries: 5_000 },
    document: { ttlMs: 7_776_000_000, maxBytes: 1_073_741_824, maxFileBytes: 52_428_800, maxEntries: 5_000 },
    generated: { ttlMs: 2_592_000_000, maxBytes: 536_870_912, maxFileBytes: 52_428_800, maxEntries: 5_000 },
    temp: { ttlMs: 86_400_000, maxBytes: 134_217_728, maxFileBytes: 10_485_760, maxEntries: 2_000 },
  };
  const out: Record<string, KindRetention> = Object.create(null);
  for (const [k, v] of Object.entries(base)) out[k] = Object.freeze({ ...v });
  return Object.freeze(out);
})();
export function failInvalid(message: string): never { throw new FileStoreError(FILE_ERROR_CODES.INVALID_INPUT, message); }
export const orDefault = <T>(v: T | undefined, d: T): T => (v === undefined ? d : v);
export const assignOptional = (target: object, key: string, value: unknown): void => {
  if (value !== undefined) (target as Record<string, unknown>)[key] = value;
};
const isNonNegIntValue = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isPosIntValue = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isBoolValue = (v: unknown): boolean => typeof v === "boolean";
const isNonNullObject = (v: unknown): boolean => typeof v === "object" && v !== null;
const isPlainProto = (p: object | null): boolean => p === Object.prototype || p === null;
interface IntInput { value: unknown; label: string }
export function nonNegInt(input: IntInput): number {
  if (!isNonNegIntValue(input.value)) failInvalid(`filestore: ${input.label} must be a non-negative safe integer`);
  return input.value as number;
}
export function posInt(input: IntInput): number {
  if (!isPosIntValue(input.value)) failInvalid(`filestore: ${input.label} must be a positive safe integer`);
  return input.value as number;
}
export function optionalBoolean(input: IntInput): boolean | undefined {
  if (input.value !== undefined) {
    if (!isBoolValue(input.value)) failInvalid(`filestore: ${input.label} must be a boolean`);
  }
  return input.value as boolean | undefined;
}
export function assertPlainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isNonNullObject(value) || Array.isArray(value)) failInvalid(`filestore: ${label} must be an object`);
  if (!isPlainProto(Object.getPrototypeOf(value))) failInvalid(`filestore: ${label} must be a plain object`);
  return value as Record<string, unknown>;
}
export function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknownKeys = Object.keys(record).filter((key) => !allowed.includes(key));
  for (const key of unknownKeys) {
    const safe = /^[A-Za-z0-9_]{1,32}$/.test(key) ? key : "(unsafe name)";
    failInvalid(`filestore: unknown ${label} field "${safe}"`);
  }
}
export const validateKindName = (kind: unknown): string => {
  if (!isKindString(kind)) failInvalid("filestore: kind must match /^[a-z][a-z0-9-]{0,63}$/");
  return kind as string;
};
const isKindString = (k: unknown): boolean => typeof k === "string" && KIND_NAME_RE.test(k);
export const validateRefKind = (refKind: unknown): string => {
  if (!isRefKindString(refKind)) failInvalid("filestore: refKind must be a lowercase token");
  return refKind as string;
};
const isRefKindString = (k: unknown): boolean => typeof k === "string" && REF_KIND_RE.test(k);
export const validateRefId = (refId: unknown): string => {
  if (!isRefIdString(refId)) failInvalid("filestore: refId must be a 1-256 char string without control characters");
  return refId as string;
};
const isRefIdString = (s: unknown): boolean => typeof s === "string" && s.length > 0 && s.length <= 256 && !CONTROL_RE.test(s);
export const validateOwner = (owner: unknown): string => {
  if (typeof owner !== "string" || !OWNER_RE.test(owner)) failInvalid("filestore: owner must be a 1-128 char identifier");
  return owner;
};
export const validateScopeId = (scopeId: unknown): string => {
  if (!isScopeString(scopeId)) failInvalid("filestore: scopeId must be a 1-200 char string without control characters");
  const s = scopeId as string;
  if (s.startsWith("scp2_") && !decodeScopeId(s)) failInvalid("filestore: scopeId has a malformed scp2_ encoding");
  return s;
};
const isScopeString = (s: unknown): boolean => typeof s === "string" && s.length > 0 && s.length <= 200 && !CONTROL_RE.test(s);
function validateNameList(input: { value: unknown; label: string; validator: (v: unknown) => string }): readonly string[] | undefined {
  if (input.value === undefined) return undefined;
  if (!Array.isArray(input.value)) failInvalid(`filestore: ${input.label} must be an array of strings`);
  return Object.freeze([...new Set(input.value.map((item) => input.validator(item)))]);
}
const isDbFileString = (s: unknown): boolean => typeof s === "string" && s.length > 0 && s.length <= 240 && !CONTROL_RE.test(s);
const isCleanPathSegment = (p: string): boolean => p.length > 0 && p !== "." && p !== "..";
const isAbsoluteDbPath = (p: string): boolean => /^([A-Za-z]:|\/)/.test(p);
function validateDbFile(dbFile: unknown): string {
  if (dbFile === undefined) return "filestore/files.sqlite";
  if (!isDbFileString(dbFile) || (dbFile as string).includes(":")) failInvalid("filestore: dbFile must be a safe relative file path without colons");
  const normalized = (dbFile as string).replace(/\\/g, "/");
  if (isAbsoluteDbPath(normalized)) failInvalid("filestore: dbFile must not be absolute");
  if (!normalized.split("/").every(isCleanPathSegment)) failInvalid("filestore: dbFile contains dot or empty segments");
  return normalized;
}
function normalizePartialPolicy(raw: unknown, label: string): Partial<KindRetention> {
  if (raw === undefined) return {};
  const r = assertPlainRecord(raw, label);
  assertAllowedKeys(r, POLICY_KEYS, label);
  if (r.retentionPolicy !== undefined) failInvalid("filestore: retentionPolicy callback is reserved and not supported");
  const out: Partial<KindRetention> = {};
  assignOptional(out, "ttlMs", r.ttlMs === undefined ? undefined : nonNegInt({ value: r.ttlMs, label: `${label}.ttlMs` }));
  assignOptional(out, "maxBytes", r.maxBytes === undefined ? undefined : nonNegInt({ value: r.maxBytes, label: `${label}.maxBytes` }));
  assignOptional(out, "maxFileBytes", r.maxFileBytes === undefined ? undefined : posInt({ value: r.maxFileBytes, label: `${label}.maxFileBytes` }));
  assignOptional(out, "maxEntries", r.maxEntries === undefined ? undefined : nonNegInt({ value: r.maxEntries, label: `${label}.maxEntries` }));
  return out;
}
function mergePolicy(...parts: readonly Partial<KindRetention>[]): KindRetention {
  const m: Partial<KindRetention> = {};
  for (const p of parts) Object.assign(m, p);
  return Object.freeze({
    ttlMs: nonNegInt({ value: m.ttlMs, label: "policy.ttlMs" }),
    maxBytes: nonNegInt({ value: m.maxBytes, label: "policy.maxBytes" }),
    maxFileBytes: posInt({ value: m.maxFileBytes, label: "policy.maxFileBytes" }),
    maxEntries: nonNegInt({ value: m.maxEntries, label: "policy.maxEntries" }),
  });
}
export interface ResolvedStoreSettings {
  dbFile: string; busyTimeoutMs: number; owner: string; scopeId?: string;
  allowedKinds?: readonly string[]; allowedRefKinds?: readonly string[];
  allowQuarantine: boolean; allowSweep: boolean; allowActiveContent: boolean;
  maxMetaBytes: number; orphanMinAgeMs: number; unknownKindPolicy: "temp" | "reject";
  policyFor(kind: string): KindRetention; isKnownKind(kind: string): boolean;
}
interface BoundedSpec { value: unknown; fallback: number; max: number; label: string }
function boundedInt(spec: BoundedSpec): number {
  const n = nonNegInt({ value: orDefault(spec.value, spec.fallback), label: spec.label });
  if (n > spec.max) failInvalid(`filestore: ${spec.label} exceeds maximum ${spec.max}`);
  return n;
}
function buildKindResolver(defaultRaw: unknown, kindsRaw: unknown): { policyFor: (kind: string) => KindRetention; isKnownKind: (kind: string) => boolean } {
  const defaultOverrides = normalizePartialPolicy(defaultRaw, "defaultKindPolicy");
  const kindOverrides: Record<string, Partial<KindRetention>> = Object.create(null);
  if (kindsRaw !== undefined) {
    const kindsObj = assertPlainRecord(kindsRaw, "kinds");
    for (const key of Object.keys(kindsObj)) kindOverrides[validateKindName(key)] = normalizePartialPolicy(kindsObj[key], "kinds entry");
  }
  const knownSet = new Set<string>(KNOWN_KINDS);
  const resolvedKnown: Record<string, KindRetention> = Object.create(null);
  for (const kind of KNOWN_KINDS) resolvedKnown[kind] = mergePolicy(DEFAULT_KIND_POLICIES[kind]!, defaultOverrides, kindOverrides[kind] ?? {});
  return {
    policyFor: (kind: string) => (knownSet.has(kind) ? resolvedKnown[kind]! : mergePolicy(resolvedKnown.temp!, kindOverrides[kind] ?? {})),
    isKnownKind: (kind: string) => knownSet.has(kind),
  };
}
function resolveUnknownKindPolicy(raw: unknown): "temp" | "reject" {
  const v = orDefault(raw, "temp");
  if (v !== "temp" && v !== "reject") failInvalid('filestore: unknownKindPolicy must be "temp" or "reject"');
  return v as "temp" | "reject";
}
export function resolveStoreSettings(raw: FilesStoreConfig | Record<string, unknown>, extraAllowed: readonly string[] = []): ResolvedStoreSettings {
  const r = assertPlainRecord(raw ?? {}, "config");
  assertAllowedKeys(r, [...STORE_CONFIG_KEYS, ...extraAllowed], "config");
  const resolver = buildKindResolver(r.defaultKindPolicy, r.kinds);
  const out: ResolvedStoreSettings = {
    dbFile: validateDbFile(r.dbFile), owner: r.owner === undefined ? "runtime" : validateOwner(r.owner), unknownKindPolicy: resolveUnknownKindPolicy(r.unknownKindPolicy),
    busyTimeoutMs: boundedInt({ value: r.busyTimeoutMs, fallback: 5000, max: 60_000, label: "busyTimeoutMs" }),
    maxMetaBytes: boundedInt({ value: r.maxMetaBytes, fallback: 32_768, max: 4_194_304, label: "maxMetaBytes" }),
    orphanMinAgeMs: boundedInt({ value: r.orphanMinAgeMs, fallback: 60_000, max: Number.MAX_SAFE_INTEGER, label: "orphanMinAgeMs" }),
    allowQuarantine: orDefault(optionalBoolean({ value: r.allowQuarantine, label: "allowQuarantine" }), true),
    allowSweep: orDefault(optionalBoolean({ value: r.allowSweep, label: "allowSweep" }), true),
    allowActiveContent: orDefault(optionalBoolean({ value: r.allowActiveContent, label: "allowActiveContent" }), false),
    policyFor: resolver.policyFor, isKnownKind: resolver.isKnownKind,
  };
  assignOptional(out, "scopeId", r.scopeId === undefined ? undefined : validateScopeId(r.scopeId));
  assignOptional(out, "allowedKinds", validateNameList({ value: r.allowedKinds, label: "allowedKinds", validator: validateKindName }));
  assignOptional(out, "allowedRefKinds", validateNameList({ value: r.allowedRefKinds, label: "allowedRefKinds", validator: validateRefKind }));
  return Object.freeze(out);
}
function narrowNameList(input: { value: unknown; label: string; fn: (v: unknown) => string; base?: readonly string[] }): readonly string[] | undefined {
  const list = validateNameList({ value: input.value, label: input.label, validator: input.fn });
  if (list === undefined) return input.base;
  if (input.base !== undefined && !list.every((x) => input.base!.includes(x))) {
    throw new FileStoreError(FILE_ERROR_CODES.PERMISSION_DENIED, `filestore: derived ${input.label} cannot widen parent permissions`);
  }
  return list;
}
function resolveScopedOwner(parent: ResolvedStoreSettings, raw: unknown, isRoot: boolean): string {
  if (raw === undefined) {
    if (isRoot) failInvalid("filestore: scope owner is required");
    return parent.owner;
  }
  const owner = validateOwner(raw);
  if (!isRoot && owner !== parent.owner) throw new FileStoreError(FILE_ERROR_CODES.INVALID_INPUT, "filestore: derived handle cannot change owner");
  return owner;
}
function resolveScopedFlag(input: { value: unknown; label: string; parent: boolean }): boolean {
  const requested = optionalBoolean({ value: input.value, label: input.label });
  if (requested === true && !input.parent) throw new FileStoreError(FILE_ERROR_CODES.PERMISSION_DENIED, `filestore: derived ${input.label} cannot widen parent permissions`);
  return requested === true;
}
/** Resolves a scoped view binding relative to its parent handle (can only narrow rights). */
export function resolveScopeBinding(parent: ResolvedStoreSettings, raw: FileScopeOptions, isRoot = false): ResolvedStoreSettings {
  const r = assertPlainRecord(raw, "scope");
  assertAllowedKeys(r, ["owner", "scopeId", "allowedKinds", "allowedRefKinds", "allowQuarantine", "allowSweep"], "scope");
  const scopeId = r.scopeId === undefined ? parent.scopeId : validateScopeId(r.scopeId);
  if (parent.scopeId !== undefined && scopeId !== parent.scopeId) throw new FileStoreError(FILE_ERROR_CODES.PERMISSION_DENIED, "filestore: cannot derive handle outside bound scopeId");
  const out: ResolvedStoreSettings = {
    ...parent, owner: resolveScopedOwner(parent, r.owner, isRoot),
    allowQuarantine: resolveScopedFlag({ value: r.allowQuarantine, label: "allowQuarantine", parent: parent.allowQuarantine }),
    allowSweep: resolveScopedFlag({ value: r.allowSweep, label: "allowSweep", parent: parent.allowSweep }),
  };
  assignOptional(out, "scopeId", scopeId);
  if (scopeId === undefined) delete (out as Partial<ResolvedStoreSettings>).scopeId;
  out.allowedKinds = narrowNameList({ value: r.allowedKinds, label: "allowedKinds", fn: validateKindName, base: parent.allowedKinds });
  out.allowedRefKinds = narrowNameList({ value: r.allowedRefKinds, label: "allowedRefKinds", fn: validateRefKind, base: parent.allowedRefKinds });
  return Object.freeze(out);
}
