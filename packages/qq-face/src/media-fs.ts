// SPDX-License-Identifier: MPL-2.0
/**
 * Binary filesystem port for face image local overrides and the disk cache.
 *
 * The port is fully injectable (tests use in-memory or real temp directories).
 * `createNodeMediaFs` is the Node default: it acquires `node:fs/promises` and
 * `node:path` through `process.getBuiltinModule` (no static `node:*` import, so
 * the package stays L1-clean and runs on hosts without Node built-ins, where
 * callers inject another implementation or omit the port entirely).
 */
export interface MediaFileEntry {
  name: string;
  size: number;
  mtimeMs: number;
}

export interface MediaFs {
  /** Read file bytes; undefined when the file does not exist. */
  readFile(path: string): Promise<Uint8Array | undefined>;
  /** Write bytes atomically (temp file + rename) inside the target directory. */
  writeFileAtomic(path: string, data: Uint8Array): Promise<void>;
  mkdirp(dir: string): Promise<void>;
  /** Remove a file; missing files are ignored. */
  remove(path: string): Promise<void>;
  /** List regular files in a directory; missing directory yields []. */
  list(dir: string): Promise<MediaFileEntry[]>;
}

interface NodeStatLike {
  size: number;
  mtimeMs: number;
  isFile(): boolean;
}

interface NodeFsPromisesLike {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  readdir(path: string, options: { withFileTypes: true }): Promise<Array<{ name: string; isFile(): boolean }>>;
  stat(path: string): Promise<NodeStatLike>;
}

interface NodePathLike {
  join(...parts: string[]): string;
  dirname(path: string): string;
}

interface BuiltinProcess {
  getBuiltinModule?: (id: string) => unknown;
}

let tempCounter = 0;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object") return undefined;
  if (error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isMissingError(input: { error: unknown }): boolean {
  return errorCode(input.error) === "ENOENT";
}

function usableNodeModules(input: { fsp: NodeFsPromisesLike; pathMod: NodePathLike }): boolean {
  if (!input.fsp) return false;
  if (!input.pathMod) return false;
  if (typeof input.fsp.readFile !== "function") return false;
  return typeof input.pathMod.join === "function";
}

function tempName(input: { path: string; join: NodePathLike["join"]; dirname: NodePathLike["dirname"] }): string {
  tempCounter += 1;
  const dir = input.dirname(input.path);
  const base = input.path.slice(dir.length).replace(/^[\\/]+/, "");
  return input.join(dir, `.${base}.tmp-${tempCounter}-${Math.random().toString(36).slice(2, 10)}`);
}

async function readFileBytes(input: { fsp: NodeFsPromisesLike; path: string }): Promise<Uint8Array | undefined> {
  try {
    const data = await input.fsp.readFile(input.path);
    return data instanceof Uint8Array ? data : new Uint8Array(data);
  } catch (error) {
    if (isMissingError({ error })) return undefined;
    throw error;
  }
}

async function writeTempFile(input: {
  fsp: NodeFsPromisesLike;
  path: string;
  data: Uint8Array;
  join: NodePathLike["join"];
  dirname: NodePathLike["dirname"];
}): Promise<void> {
  await input.fsp.mkdir(input.dirname(input.path), { recursive: true });
  const temp = tempName({ path: input.path, join: input.join, dirname: input.dirname });
  try {
    await input.fsp.writeFile(temp, input.data);
    await input.fsp.rename(temp, input.path);
  } catch (error) {
    try {
      await input.fsp.unlink(temp);
    } catch {
      /* best-effort cleanup */
    }
    throw error;
  }
}

async function removeQuietly(input: { fsp: NodeFsPromisesLike; path: string }): Promise<void> {
  try {
    await input.fsp.unlink(input.path);
  } catch (error) {
    if (!isMissingError({ error })) throw error;
  }
}

async function statEntry(input: {
  fsp: NodeFsPromisesLike;
  join: NodePathLike["join"];
  dir: string;
  name: string;
}): Promise<MediaFileEntry | undefined> {
  try {
    const stat = await input.fsp.stat(input.join(input.dir, input.name));
    if (!stat.isFile()) return undefined;
    return { name: input.name, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return undefined;
  }
}

async function listDirectory(input: {
  fsp: NodeFsPromisesLike;
  join: NodePathLike["join"];
  dir: string;
}): Promise<MediaFileEntry[]> {
  let entries: Array<{ name: string; isFile(): boolean }>;
  try {
    entries = await input.fsp.readdir(input.dir, { withFileTypes: true });
  } catch (error) {
    if (isMissingError({ error })) return [];
    throw error;
  }
  const out: MediaFileEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const described = await statEntry({ fsp: input.fsp, join: input.join, dir: input.dir, name: entry.name });
    if (described !== undefined) out.push(described);
  }
  return out;
}

function loadNodeModules(): { fsp: NodeFsPromisesLike; pathMod: NodePathLike } | undefined {
  const proc = (globalThis as { process?: BuiltinProcess }).process;
  const getBuiltin = proc?.getBuiltinModule;
  if (typeof getBuiltin !== "function") return undefined;
  try {
    const fsp = getBuiltin.call(proc, "node:fs/promises") as NodeFsPromisesLike;
    const pathMod = getBuiltin.call(proc, "node:path") as NodePathLike;
    if (!usableNodeModules({ fsp, pathMod })) return undefined;
    return { fsp, pathMod };
  } catch {
    return undefined;
  }
}

/** Node implementation backed by `node:fs/promises`; undefined off Node. */
export function createNodeMediaFs(): MediaFs | undefined {
  const modules = loadNodeModules();
  if (!modules) return undefined;
  const { fsp, pathMod } = modules;
  const { join, dirname } = pathMod;
  return {
    readFile: (path) => readFileBytes({ fsp, path }),
    writeFileAtomic: (path, data) => writeTempFile({ fsp, path, data, join, dirname }),
    mkdirp: async (dir) => {
      await fsp.mkdir(dir, { recursive: true });
    },
    remove: (path) => removeQuietly({ fsp, path }),
    list: (dir) => listDirectory({ fsp, join, dir }),
  };
}
