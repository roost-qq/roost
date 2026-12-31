// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/depot — dependency resolution helpers (semver constraints, content hashing, store layout).
 * Zero runtime dependencies: Node built-ins only.
 */
import { createHash } from "node:crypto";

export {
  applyCleanupPlan,
  cleanupPlanMatches,
  createGraph,
  why,
  findOrphans,
  planAutoremove,
  planCleanup,
  removeNodes,
  validateCleanupEntries,
  validateGraphRemoval,
} from "./graph.js";
export type {
  AutoremovePlan,
  CleanupEntry,
  CleanupOptions,
  CleanupPlanItem,
  DependencyEdge,
  DependencyGraph,
} from "./graph.js";

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

export function parseSemver(version: string): SemVer {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (!m) throw new Error(`depot: invalid semver "${version}"`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), raw: version.trim() };
}

function cmp(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** Supported range forms: `*`, exact `1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3`. */
export function satisfies(version: string, range: string): boolean {
  const v = parseSemver(version);
  const r = range.trim();
  if (r === "*" || r === "") return true;
  if (r.startsWith("^")) {
    const base = parseSemver(r.slice(1));
    if (cmp(v, base) < 0) return false;
    if (base.major > 0) return v.major === base.major;
    if (base.minor > 0) return v.major === 0 && v.minor === base.minor;
    return v.major === 0 && v.minor === 0 && v.patch === base.patch;
  }
  if (r.startsWith("~")) {
    const base = parseSemver(r.slice(1));
    return cmp(v, base) >= 0 && v.major === base.major && v.minor === base.minor;
  }
  if (r.startsWith(">=")) {
    return cmp(v, parseSemver(r.slice(2))) >= 0;
  }
  return cmp(v, parseSemver(r)) === 0;
}

/**
 * Resolve a version satisfying every consumer constraint.
 * Returns the highest matching version, or null when constraints have no intersection.
 */
export function resolveVersion(constraints: string[], versions: string[]): string | null {
  const candidates = versions
    .map((raw) => ({ raw, v: parseSemver(raw) }))
    .filter(({ raw }) => constraints.every((range) => satisfies(raw, range)))
    .sort((a, b) => cmp(b.v, a.v));
  return candidates.length > 0 ? candidates[0]!.raw : null;
}

export function contentHash(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Content-addressed store path (portable forward-slash layout): <root>/<name>@<version>/<sha256>. */
export function storePath(storeRoot: string, name: string, version: string, sha256: string): string {
  const root = storeRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  return `${root}/${name}@${version}/${sha256}`;
}
