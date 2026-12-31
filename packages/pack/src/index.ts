// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/pack — feature pack manifest validation and module reference checks.
 * Pure TypeScript: no Node built-ins; strict SemVer checks live in ./semver.ts.
 */
import { parseSemverStrict, resolveVersionStrict } from "./semver.js";

export interface PackModuleRef {
  name: string;
  range: string;
}

export interface PackManifest {
  id: string;
  version: string;
  title: string;
  modules: PackModuleRef[];
  license: string;
  maintainer: string;
  sourceUrl: string;
  description?: string;
  defaults?: Record<string, unknown>;
  scenarios?: string[];
  provides?: string[];
}

export interface PackValidationResult {
  ok: boolean;
  errors: string[];
}

export interface AvailableModule {
  name: string;
  version: string;
}

interface ManifestErrors {
  value: Record<string, unknown>;
  errors: string[];
}

interface FieldErrors extends ManifestErrors {
  field: string;
}

interface ModuleItemErrors {
  item: unknown;
  index: number;
  errors: string[];
}

interface ModuleRefErrors {
  ref: PackModuleRef;
  available: AvailableModule[];
  errors: string[];
}

const PACK_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const REQUIRED_STRING_FIELDS = ["id", "version", "title", "license", "maintainer", "sourceUrl"] as const;
const OPTIONAL_FIELDS = ["description", "defaults", "scenarios", "provides"] as const;
const ALLOWED_FIELDS = new Set<string>([...REQUIRED_STRING_FIELDS, "modules", ...OPTIONAL_FIELDS]);
const MODULE_FIELDS = new Set<string>(["name", "range"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function checkRequiredString(input: FieldErrors): void {
  const { value, field, errors } = input;
  if (value[field] === undefined) {
    errors.push(`pack.${field} is required`);
    return;
  }
  if (!isNonEmptyString(value[field])) {
    errors.push(`pack.${field} must be a non-empty string`);
  }
}

function checkVersion(input: ManifestErrors): void {
  const { value, errors } = input;
  if (!isNonEmptyString(value.version)) return;
  try {
    parseSemverStrict(value.version);
  } catch {
    errors.push(`pack.version must be a valid semver string (got "${value.version}")`);
  }
}

function checkSourceUrl(input: ManifestErrors): void {
  const { value, errors } = input;
  if (!isNonEmptyString(value.sourceUrl)) return;
  try {
    const parsed = new URL(value.sourceUrl);
    if (!parsed.protocol) errors.push("pack.sourceUrl must be an absolute URI");
  } catch {
    errors.push(`pack.sourceUrl must be a valid URI (got "${value.sourceUrl}")`);
  }
}

function checkUnknownFields(input: ManifestErrors): void {
  for (const key of Object.keys(input.value)) {
    if (!ALLOWED_FIELDS.has(key)) {
      input.errors.push(`pack.${key} is not an allowed field (embedded code and unknown fields are rejected)`);
    }
  }
}

function checkModuleItem(input: ModuleItemErrors): void {
  const path = `pack.modules[${input.index}]`;
  const item = input.item;
  if (!isRecord(item)) {
    input.errors.push(`${path} must be an object`);
    return;
  }
  for (const key of Object.keys(item)) {
    if (!MODULE_FIELDS.has(key)) input.errors.push(`${path}.${key} is not an allowed field`);
  }
  if (!isNonEmptyString(item.name)) input.errors.push(`${path}.name must be a non-empty string`);
  if (!isNonEmptyString(item.range)) input.errors.push(`${path}.range must be a non-empty string`);
}

function checkModules(input: ManifestErrors): void {
  const { value, errors } = input;
  if (value.modules === undefined) {
    errors.push("pack.modules is required");
    return;
  }
  if (!Array.isArray(value.modules)) {
    errors.push("pack.modules must be an array");
    return;
  }
  if (value.modules.length === 0) {
    errors.push("pack.modules must contain at least one module");
    return;
  }
  value.modules.forEach((item, index) => checkModuleItem({ item, index, errors }));
}

function checkStringArrayField(input: FieldErrors): void {
  const { value, field, errors } = input;
  const list = value[field];
  if (list === undefined) return;
  if (!Array.isArray(list)) {
    errors.push(`pack.${field} must be an array of strings`);
    return;
  }
  if (list.some((item) => typeof item !== "string")) {
    errors.push(`pack.${field} must be an array of strings`);
  }
}

function checkOptionalFields(input: ManifestErrors): void {
  const { value, errors } = input;
  if (value.description !== undefined && typeof value.description !== "string") {
    errors.push("pack.description must be a string");
  }
  if (value.defaults !== undefined && !isRecord(value.defaults)) {
    errors.push("pack.defaults must be an object");
  }
  checkStringArrayField({ value, field: "scenarios", errors });
  checkStringArrayField({ value, field: "provides", errors });
}

/** Validate an unknown value against the pack.json manifest contract. */
export function validatePack(value: unknown): PackValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { ok: false, errors: ["pack manifest must be a JSON object"] };
  }
  for (const field of REQUIRED_STRING_FIELDS) checkRequiredString({ value, field, errors });
  if (isNonEmptyString(value.id) && !PACK_ID_PATTERN.test(value.id)) {
    errors.push(`pack.id must match ${PACK_ID_PATTERN.source} (got "${value.id}")`);
  }
  checkVersion({ value, errors });
  checkSourceUrl({ value, errors });
  checkModules({ value, errors });
  checkOptionalFields({ value, errors });
  checkUnknownFields({ value, errors });
  return { ok: errors.length === 0, errors };
}

function checkModuleRef(input: ModuleRefErrors): void {
  const { ref, available, errors } = input;
  const versions = available.filter((item) => item.name === ref.name).map((item) => item.version);
  if (versions.length === 0) {
    errors.push(`module "${ref.name}" is not available`);
    return;
  }
  let resolved: string | null;
  try {
    resolved = resolveVersionStrict([ref.range], versions);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    errors.push(`module "${ref.name}" has an invalid range "${ref.range}": ${detail}`);
    return;
  }
  if (resolved === null) {
    errors.push(`module "${ref.name}" versions [${versions.join(", ")}] do not satisfy range "${ref.range}"`);
  }
}

/** Verify every module reference exists in `available` and has a version satisfying its range. */
export function checkPackModules(pack: PackManifest, available: AvailableModule[]): PackValidationResult {
  const errors: string[] = [];
  for (const ref of pack.modules) checkModuleRef({ ref, available, errors });
  return { ok: errors.length === 0, errors };
}
