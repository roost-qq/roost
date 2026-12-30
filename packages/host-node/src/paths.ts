// SPDX-License-Identifier: MPL-2.0
/**
 * Path containment for the Node host: every host-visible path stays inside dataDir.
 */
import { isAbsolute, relative, resolve } from "node:path";

export function resolveDataPath(base: string, target: string): string {
  const abs = isAbsolute(target) ? resolve(target) : resolve(base, target);
  const rel = relative(resolve(base), abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`host: path escapes data directory: ${target}`);
  }
  return abs;
}
