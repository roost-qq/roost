// SPDX-License-Identifier: MPL-2.0
/**
 * Static asset resolution for the WebUI: allowlist MIME types, path traversal
 * rejection (`..`, encoded dots, backslash, NUL, absolute paths) and uniform
 * security headers. Only files inside the configured assets directory are
 * ever served; HTTP handlers never touch other filesystem locations.
 */
import { readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { UiWebError } from "./errors.js";

export const DEFAULT_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
});

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
});

export function defaultAssetsDir(): string {
  return fileURLToPath(new URL("../assets/", import.meta.url));
}

function hasForbiddenSegments(path: string): boolean {
  if (path.includes("\\") || path.includes("\0")) return true;
  return path.split("/").includes("..");
}

function staticRelativeName(pathname: string): string {
  if (!pathname.startsWith("/")) throw new UiWebError("ROOST-E-WEB-007", "invalid asset path");
  if (hasForbiddenSegments(pathname)) throw new UiWebError("ROOST-E-WEB-007", "invalid asset path");
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (relative.length === 0) throw new UiWebError("ROOST-E-WEB-007", "invalid asset path");
  return relative;
}

function assertWithinAssetsDir(full: string, root: string): void {
  if (full === root) return;
  if (full.startsWith(root + sep)) return;
  throw new UiWebError("ROOST-E-WEB-007", "invalid asset path");
}

/**
 * Maps a decoded request pathname to an asset file inside `assetsDir`.
 * Rejects traversal, absolute/encoded bypasses and unknown extensions (404).
 */
export function resolveStaticPath(pathname: string, assetsDir: string): string | undefined {
  const relative = staticRelativeName(pathname);
  const extension = relative.slice(relative.lastIndexOf("."));
  if (MIME_BY_EXTENSION[extension] === undefined) return undefined;
  const root = resolve(assetsDir);
  const full = resolve(join(root, relative));
  assertWithinAssetsDir(full, root);
  return full;
}

export function mimeForPath(path: string): string | undefined {
  const extension = path.slice(path.lastIndexOf("."));
  return MIME_BY_EXTENSION[extension];
}

export async function readStaticAsset(pathname: string, assetsDir: string): Promise<{ body: Buffer; contentType: string }> {
  const file = resolveStaticPath(pathname, assetsDir);
  if (file === undefined) throw new UiWebError("ROOST-E-WEB-007", `asset not found: ${pathname}`);
  const mime = mimeForPath(file);
  if (mime === undefined) throw new UiWebError("ROOST-E-WEB-007", `asset not found: ${pathname}`);
  let body: Buffer;
  try {
    body = readFileSync(file);
  } catch {
    throw new UiWebError("ROOST-E-WEB-007", `asset not found: ${pathname}`);
  }
  return { body, contentType: mime };
}
