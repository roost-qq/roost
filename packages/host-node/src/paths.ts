// SPDX-License-Identifier: MPL-2.0
/**
 * Path containment for the Node host: every host-visible path stays inside dataDir.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";

function escapesBase(base: string, abs: string): boolean {
  const rel = relative(base, abs);
  if (isAbsolute(rel)) return true;
  if (rel === "..") return true;
  return rel.startsWith(`..${sep}`);
}

export function resolveDataPath(base: string, target: string): string {
  const root = resolve(base);
  const abs = isAbsolute(target) ? resolve(target) : resolve(root, target);
  if (escapesBase(root, abs)) {
    throw new Error(`host: path escapes data directory: ${target}`);
  }
  return abs;
}
