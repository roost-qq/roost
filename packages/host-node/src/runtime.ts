// SPDX-License-Identifier: MPL-2.0
/**
 * Node Host API factory: platform info, filesystem, hashing, clock, UUID,
 * fetch/sleep and the SQLite bridge (`host.sql`).
 */
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { HostApi, HostFs } from "@roost/sdk";
import { resolveDataPath } from "./paths.js";
import { createNodeSql } from "./sql.js";

export interface NodeHostOptions {
  dataDir?: string;
  busyTimeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export type NodeHost = HostApi;

export interface NodeHostRuntime {
  readonly host: NodeHost;
  closeAll(): void;
}

export function createNodeHostRuntime(options: NodeHostOptions = {}): NodeHostRuntime {
  const env = options.env ?? process.env;
  const dataDir = resolve(options.dataDir ?? env.ROOST_DATA_DIR ?? join(homedir(), ".roost"));
  const sqlRuntime = createNodeSql({ dataDir, busyTimeoutMs: options.busyTimeoutMs });
  const fsApi: HostFs = {
    async readText(file) {
      return fs.readFile(resolveDataPath(dataDir, file), "utf8");
    },
    async writeText(file, text) {
      const target = resolveDataPath(dataDir, file);
      await fs.mkdir(join(target, ".."), { recursive: true });
      await fs.writeFile(target, text, "utf8");
    },
    async exists(file) {
      try {
        await fs.access(resolveDataPath(dataDir, file));
        return true;
      } catch {
        return false;
      }
    },
    async mkdirp(dir) {
      await fs.mkdir(resolveDataPath(dataDir, dir), { recursive: true });
    },
  };
  const host: NodeHost = {
    platform: { os: process.platform, arch: process.arch, node: process.version },
    dataDir,
    now: () => Date.now(),
    uuid: () => randomUUID(),
    sha256: (data) => createHash("sha256").update(data).digest("hex"),
    fs: fsApi,
    sql: sqlRuntime.sql,
    fetch: (input, init) => globalThis.fetch(input, init),
    sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
  };
  return { host, closeAll: () => sqlRuntime.closeAll() };
}

export function createNodeHost(options: NodeHostOptions = {}): NodeHost {
  return createNodeHostRuntime(options).host;
}
