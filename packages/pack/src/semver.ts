// SPDX-License-Identifier: MPL-2.0
/**
 * Strict SemVer 2.0.0 parsing, precedence and pack version-range matching.
 * Core numeric identifiers are kept as strings so arbitrarily long versions
 * compare without precision loss.
 */
export interface SemVerValue {
  major: string;
  minor: string;
  patch: string;
  prerelease: string[];
  build: string[];
  raw: string;
}

export interface ParsedRange {
  kind: "any" | "exact" | "caret" | "tilde" | "gte";
  base?: SemVerValue;
}

const NUMERIC = /^(?:0|[1-9][0-9]*)$/;
const PRERELEASE_IDENTIFIER = /^(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)$/;
const BUILD_IDENTIFIER = /^[0-9A-Za-z-]+$/;
const NUMERIC_IDENTIFIER = /^[0-9]+$/;

/** Official semver.org regular expression (numbered capture groups, ECMA-262 compatible). */
export const SEMVER_PATTERN =
  "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-((?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$";

function invalidSemver(input: { raw: string }): Error {
  return new Error(`depot: invalid semver "${input.raw}"`);
}

function parseBuildIdentifiers(input: { raw: string; buildText: string }): string[] {
  if (input.buildText.length === 0) throw invalidSemver({ raw: input.raw });
  const parts = input.buildText.split(".");
  for (const part of parts) {
    if (!BUILD_IDENTIFIER.test(part)) throw invalidSemver({ raw: input.raw });
  }
  return parts;
}

function parsePrereleaseIdentifiers(input: { raw: string; preText: string }): string[] {
  if (input.preText.length === 0) throw invalidSemver({ raw: input.raw });
  const parts = input.preText.split(".");
  for (const part of parts) {
    if (!PRERELEASE_IDENTIFIER.test(part)) throw invalidSemver({ raw: input.raw });
  }
  return parts;
}

function parseCore(input: { raw: string; coreText: string }): [string, string, string] {
  const parts = input.coreText.split(".");
  if (parts.length !== 3) throw invalidSemver({ raw: input.raw });
  for (const part of parts) {
    if (!NUMERIC.test(part)) throw invalidSemver({ raw: input.raw });
  }
  return [parts[0]!, parts[1]!, parts[2]!];
}

function splitBuild(input: { raw: string; text: string }): { core: string; build: string[] } {
  const index = input.text.indexOf("+");
  if (index === -1) return { core: input.text, build: [] };
  const buildText = input.text.slice(index + 1);
  if (buildText.includes("+")) throw invalidSemver({ raw: input.raw });
  return { core: input.text.slice(0, index), build: parseBuildIdentifiers({ raw: input.raw, buildText }) };
}

function splitPrerelease(input: { raw: string; text: string }): { core: string; prerelease: string[] } {
  const index = input.text.indexOf("-");
  if (index === -1) return { core: input.text, prerelease: [] };
  const preText = input.text.slice(index + 1);
  return { core: input.text.slice(0, index), prerelease: parsePrereleaseIdentifiers({ raw: input.raw, preText }) };
}

export function parseSemverStrict(input: string): SemVerValue {
  if (typeof input !== "string") throw invalidSemver({ raw: String(input) });
  if (input.length === 0) throw invalidSemver({ raw: input });
  const buildPart = splitBuild({ raw: input, text: input });
  const prePart = splitPrerelease({ raw: input, text: buildPart.core });
  const [major, minor, patch] = parseCore({ raw: input, coreText: prePart.core });
  return { major, minor, patch, prerelease: prePart.prerelease, build: buildPart.build, raw: input };
}

function compareNumericStrings(input: { left: string; right: string }): number {
  if (input.left.length !== input.right.length) return input.left.length < input.right.length ? -1 : 1;
  if (input.left === input.right) return 0;
  return input.left < input.right ? -1 : 1;
}

function compareIdentifiers(input: { left: string; right: string }): number {
  const leftNumeric = NUMERIC_IDENTIFIER.test(input.left);
  const rightNumeric = NUMERIC_IDENTIFIER.test(input.right);
  if (leftNumeric && rightNumeric) return compareNumericStrings(input);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  if (input.left === input.right) return 0;
  return input.left < input.right ? -1 : 1;
}

function emptyPrereleaseOrder(left: string[], right: string[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  return left.length === 0 ? 1 : -1;
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 || right.length === 0) return emptyPrereleaseOrder(left, right);
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const diff = compareIdentifiers({ left: left[index]!, right: right[index]! });
    if (diff !== 0) return diff;
  }
  return Math.sign(left.length - right.length);
}

/** SemVer precedence comparison; build metadata is ignored. */
export function compareSemver(left: SemVerValue, right: SemVerValue): number {
  const major = compareNumericStrings({ left: left.major, right: right.major });
  if (major !== 0) return major;
  const minor = compareNumericStrings({ left: left.minor, right: right.minor });
  if (minor !== 0) return minor;
  const patch = compareNumericStrings({ left: left.patch, right: right.patch });
  if (patch !== 0) return patch;
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** Supported range forms: `*`, exact `1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3`. */
export function parseRange(range: string): ParsedRange {
  const trimmed = range.trim();
  if (trimmed === "*" || trimmed === "") return { kind: "any" };
  if (trimmed.startsWith("^")) return { kind: "caret", base: parseSemverStrict(trimmed.slice(1)) };
  if (trimmed.startsWith("~")) return { kind: "tilde", base: parseSemverStrict(trimmed.slice(1)) };
  if (trimmed.startsWith(">=")) return { kind: "gte", base: parseSemverStrict(trimmed.slice(2)) };
  return { kind: "exact", base: parseSemverStrict(trimmed) };
}

function isZero(input: { value: string }): boolean {
  return input.value === "0";
}

function sameMajorMinor(version: SemVerValue, base: SemVerValue): boolean {
  if (version.major !== base.major) return false;
  return version.minor === base.minor;
}

function sameCore(version: SemVerValue, base: SemVerValue): boolean {
  if (!sameMajorMinor(version, base)) return false;
  return version.patch === base.patch;
}

function caretZeroMinorAllows(version: SemVerValue, base: SemVerValue): boolean {
  if (!isZero({ value: version.major })) return false;
  return version.minor === base.minor;
}

function caretZeroPatchAllows(version: SemVerValue, base: SemVerValue): boolean {
  if (!isZero({ value: version.major })) return false;
  if (!isZero({ value: version.minor })) return false;
  return version.patch === base.patch;
}

function upperBoundAllows(input: { version: SemVerValue; base: SemVerValue; kind: "caret" | "tilde" }): boolean {
  if (input.kind === "tilde") return sameMajorMinor(input.version, input.base);
  if (!isZero({ value: input.base.major })) return input.version.major === input.base.major;
  if (!isZero({ value: input.base.minor })) return caretZeroMinorAllows(input.version, input.base);
  return caretZeroPatchAllows(input.version, input.base);
}

function prereleaseAllowed(version: SemVerValue, base: SemVerValue): boolean {
  if (version.prerelease.length === 0) return true;
  if (base.prerelease.length === 0) return false;
  return sameCore(version, base);
}

function matchesRange(version: SemVerValue, range: ParsedRange): boolean {
  if (range.kind === "any") return true;
  const base = range.base!;
  if (!prereleaseAllowed(version, base)) return false;
  const order = compareSemver(version, base);
  if (range.kind === "exact") return order === 0;
  if (range.kind === "gte") return order >= 0;
  if (order < 0) return false;
  return upperBoundAllows({ version, base, kind: range.kind });
}

export function satisfiesRange(version: string, range: string): boolean {
  return matchesRange(parseSemverStrict(version), parseRange(range));
}

function tryParseSemver(input: { raw: string }): SemVerValue | null {
  try {
    return parseSemverStrict(input.raw);
  } catch {
    return null;
  }
}

/**
 * Resolve a version satisfying every constraint; returns the highest matching
 * version or null. Invalid available versions are ignored; invalid ranges throw.
 */
export function resolveVersionStrict(constraints: string[], versions: string[]): string | null {
  const ranges = constraints.map((range) => parseRange(range));
  const candidates: SemVerValue[] = [];
  for (const raw of versions) {
    const parsed = tryParseSemver({ raw });
    if (!parsed) continue;
    if (ranges.every((range) => matchesRange(parsed, range))) candidates.push(parsed);
  }
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => compareSemver(right, left));
  return candidates[0]!.raw;
}
