// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/host-node — Host API implementation for the Node shell (host-node).
 * This is the only package that imports node:* filesystem/crypto/os primitives directly.
 */
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export interface NodeHostOptions {
  dataDir?: string;
}

export interface HostFs {
  readText(file: string): Promise<string>;
  writeText(file: string, text: string): Promise<void>;
  exists(file: string): Promise<boolean>;
  mkdirp(dir: string): Promise<void>;
}

export interface NodeHost {
  readonly platform: { os: string; arch: string; node: string };
  readonly dataDir: string;
  now(): number;
  uuid(): string;
  sha256(data: string | Uint8Array): string;
  readonly fs: HostFs;
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
  sleep(ms: number): Promise<void>;
}

function inside(base: string, target: string): string {
  const abs = isAbsolute(target) ? resolve(target) : resolve(base, target);
  const rel = relative(resolve(base), abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`host: path escapes data directory: ${target}`);
  }
  return abs;
}

export function createNodeHost(options: NodeHostOptions = {}): NodeHost {
  const dataDir = resolve(options.dataDir ?? process.env.ROOST_DATA_DIR ?? join(homedir(), ".roost"));
  return {
    platform: { os: process.platform, arch: process.arch, node: process.version },
    dataDir,
    now: () => Date.now(),
    uuid: () => randomUUID(),
    sha256: (data) => createHash("sha256").update(data).digest("hex"),
    fs: {
      async readText(file) {
        return fs.readFile(inside(dataDir, file), "utf8");
      },
      async writeText(file, text) {
        const target = inside(dataDir, file);
        await fs.mkdir(join(target, ".."), { recursive: true });
        await fs.writeFile(target, text, "utf8");
      },
      async exists(file) {
        try {
          await fs.access(inside(dataDir, file));
          return true;
        } catch {
          return false;
        }
      },
      async mkdirp(dir) {
        await fs.mkdir(inside(dataDir, dir), { recursive: true });
      },
    },
    fetch: (input, init) => globalThis.fetch(input, init),
    sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
  };
}
