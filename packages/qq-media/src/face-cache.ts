// SPDX-License-Identifier: MPL-2.0
/**
 * Face image local override and disk cache access with TTL/LRU bounds.
 * All file access goes through the injectable `MediaFs` port.
 */
import {
  faceImageFileName,
  sanitizeSummary,
  validateImageBytes,
  type ImageMime,
  type MediaFileEntry,
  type MediaFs,
} from "@roost/qq-face";

export interface FaceCacheConfig {
  fs: MediaFs | undefined;
  localDir: string | undefined;
  cacheDir: string | undefined;
  maxBytes: number;
  maxDimension: number;
  cacheTtlMs: number;
  maxCacheFiles: number;
  maxCacheBytes: number;
  now: () => number;
  log: (...args: unknown[]) => void;
}

export type FaceImageSource = "local" | "cache";

export type CachedImageResult =
  | { ok: true; bytes: Uint8Array; mime: ImageMime; source: FaceImageSource }
  | { ok: false; reason: string };

const MIMES: readonly ImageMime[] = ["image/png", "image/jpeg"];
const CACHE_NAME_RE = /^(\d+)\.(png|jpg)$/;

function failure(reason: string): CachedImageResult {
  return { ok: false, reason };
}

function validateForConfig(input: { bytes: Uint8Array; config: FaceCacheConfig }): CachedImageResult | undefined {
  const checked = validateImageBytes({
    bytes: input.bytes,
    maxBytes: input.config.maxBytes,
    maxDimension: input.config.maxDimension,
  });
  if (!checked.ok) return failure("invalid");
  return undefined;
}

async function readLocalFile(input: {
  fs: MediaFs;
  dir: string;
  faceId: number;
  mime: ImageMime;
  config: FaceCacheConfig;
}): Promise<CachedImageResult | "missing"> {
  const name = faceImageFileName({ faceId: input.faceId, mime: input.mime });
  if (name === undefined) return failure("local-invalid");
  let bytes: Uint8Array | undefined;
  try {
    bytes = await input.fs.readFile(`${input.dir}/${name}`);
  } catch {
    return failure("local-invalid");
  }
  if (bytes === undefined) return "missing";
  const invalid = validateForConfig({ bytes, config: input.config });
  if (invalid !== undefined) return failure("local-invalid");
  return { ok: true, bytes, mime: input.mime, source: "local" };
}

/** Read an operator-provided local override (`<faceId>.png` / `<faceId>.jpg`). */
export async function readLocalImage(input: { config: FaceCacheConfig; faceId: number }): Promise<CachedImageResult | undefined> {
  const fs = input.config.fs;
  const dir = input.config.localDir;
  if (!fs) return undefined;
  if (!dir) return undefined;
  for (const mime of MIMES) {
    const result = await readLocalFile({ fs, dir, faceId: input.faceId, mime, config: input.config });
    if (result === "missing") continue;
    return result;
  }
  return undefined;
}

function cacheEntryOf(input: { entries: MediaFileEntry[]; name: string }): MediaFileEntry | undefined {
  return input.entries.find((item) => item.name === input.name);
}

function entryExpired(input: { entry: MediaFileEntry; config: FaceCacheConfig }): boolean {
  return input.config.now() - input.entry.mtimeMs > input.config.cacheTtlMs;
}

async function readCacheFile(input: {
  fs: MediaFs;
  dir: string;
  faceId: number;
  mime: ImageMime;
  entries: MediaFileEntry[];
  config: FaceCacheConfig;
}): Promise<CachedImageResult | undefined> {
  const name = faceImageFileName({ faceId: input.faceId, mime: input.mime });
  if (name === undefined) return undefined;
  const entry = cacheEntryOf({ entries: input.entries, name });
  if (!entry) return undefined;
  if (entryExpired({ entry, config: input.config })) {
    await input.fs.remove(`${input.dir}/${name}`).catch(() => {});
    return undefined;
  }
  let bytes: Uint8Array | undefined;
  try {
    bytes = await input.fs.readFile(`${input.dir}/${name}`);
  } catch {
    return undefined;
  }
  if (bytes === undefined) return undefined;
  const invalid = validateForConfig({ bytes, config: input.config });
  if (invalid !== undefined) {
    await input.fs.remove(`${input.dir}/${name}`).catch(() => {});
    return undefined;
  }
  return { ok: true, bytes, mime: input.mime, source: "cache" };
}

/** Read a validated, non-expired disk cache entry if present. */
export async function readCachedImage(input: { config: FaceCacheConfig; faceId: number }): Promise<CachedImageResult | undefined> {
  const fs = input.config.fs;
  const dir = input.config.cacheDir;
  if (!fs) return undefined;
  if (!dir) return undefined;
  let entries: MediaFileEntry[];
  try {
    entries = await fs.list(dir);
  } catch {
    return undefined;
  }
  for (const mime of MIMES) {
    const result = await readCacheFile({ fs, dir, faceId: input.faceId, mime, entries, config: input.config });
    if (result !== undefined) return result;
  }
  return undefined;
}

function shouldEvict(input: {
  entry: MediaFileEntry;
  totalFiles: number;
  totalBytes: number;
  config: FaceCacheConfig;
}): boolean {
  if (input.config.now() - input.entry.mtimeMs > input.config.cacheTtlMs) return true;
  if (input.totalFiles > input.config.maxCacheFiles) return true;
  return input.totalBytes > input.config.maxCacheBytes;
}

function cacheEntriesOf(input: { entries: MediaFileEntry[] }): MediaFileEntry[] {
  return input.entries.filter((entry) => CACHE_NAME_RE.test(entry.name)).sort((a, b) => a.mtimeMs - b.mtimeMs);
}

async function cleanupCache(input: { config: FaceCacheConfig }): Promise<void> {
  const fs = input.config.fs;
  const dir = input.config.cacheDir;
  if (!fs) return;
  if (!dir) return;
  const entries = cacheEntriesOf({ entries: await fs.list(dir) });
  let totalFiles = entries.length;
  let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of entries) {
    if (!shouldEvict({ entry, totalFiles, totalBytes, config: input.config })) return;
    await fs.remove(`${dir}/${entry.name}`).catch(() => {});
    totalFiles -= 1;
    totalBytes -= entry.size;
  }
}

/** Atomically write a validated image to the disk cache and enforce bounds. */
export async function writeCachedImage(input: {
  config: FaceCacheConfig;
  faceId: number;
  bytes: Uint8Array;
  mime: ImageMime;
}): Promise<void> {
  const fs = input.config.fs;
  const dir = input.config.cacheDir;
  if (!fs) return;
  if (!dir) return;
  const name = faceImageFileName({ faceId: input.faceId, mime: input.mime });
  if (name === undefined) return;
  try {
    await fs.mkdirp(dir);
    await fs.writeFileAtomic(`${dir}/${name}`, input.bytes);
    await cleanupCache({ config: input.config });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    input.config.log("qq-face image cache write failed", sanitizeSummary({ text: message, limit: 120 }));
  }
}
