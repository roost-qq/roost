#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
/**
 * Build step for @roost/host-android.
 *
 * Rebuilds @roost/kernel with the local TypeScript compiler, then wraps the
 * compiled ESM output (packages/kernel/dist/index.js) into a single classic
 * script that QuickJS-ng can evaluate and that exposes `globalThis.RoostKernel`.
 * No kernel logic is copied or rewritten; only ESM export syntax is removed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(packageRoot, "..", "..");
const kernelDir = join(repoRoot, "packages", "kernel");
const kernelDist = join(kernelDir, "dist", "index.js");
const outputFile = join(
  packageRoot,
  "android",
  "app",
  "src",
  "main",
  "assets",
  "roost",
  "kernel.bundle.js",
);

const EXPORT_DECLARATION = /^export\s+(class|function|const|let|var|async\s+function)\s+([A-Za-z_$][\w$]*)/;
const EXPORT_LIST = /^export\s*\{([^}]*)\}\s*;?\s*$/;
const FORBIDDEN = [
  { name: "static import", pattern: /^\s*import\b/m },
  { name: "dynamic import()", pattern: /\bimport\s*\(/ },
  { name: "require()", pattern: /\brequire\s*\(/ },
  { name: "node: specifier", pattern: /["']node:[^"']+["']/ },
];
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function validateSelfContained(source) {
  for (const { name, pattern } of FORBIDDEN) {
    if (pattern.test(source)) throw new Error(`wrap: kernel source must be self-contained (found ${name})`);
  }
}

function collectExportEntry(entry, exportMap) {
  const parts = entry.split(/\s+as\s+/);
  const local = parts[0].trim();
  const exported = (parts[1] ?? parts[0]).trim();
  if (!IDENTIFIER.test(local) || !IDENTIFIER.test(exported)) {
    throw new Error(`wrap: unsupported export entry "${entry}"`);
  }
  exportMap.set(exported, local);
}

function transformExportList(line, exportMap) {
  const list = EXPORT_LIST.exec(line);
  if (!list) return false;
  const entries = list[1]
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  for (const entry of entries) collectExportEntry(entry, exportMap);
  return true;
}

function transformLine(line, exportMap) {
  const declaration = EXPORT_DECLARATION.exec(line);
  if (declaration) {
    exportMap.set(declaration[2], declaration[2]);
    return line.replace(/^export\s+/, "");
  }
  if (transformExportList(line, exportMap)) return null;
  if (/^\s*export\b/.test(line)) throw new Error(`wrap: unsupported export syntax: ${line.trim()}`);
  return line;
}

function isSourceMapComment(line) {
  return line.startsWith("//# sourceMappingURL=");
}

function transformSource(source, exportMap) {
  const body = [];
  for (const line of source.replace(/\r\n/g, "\n").split("\n")) {
    if (isSourceMapComment(line)) continue;
    const transformed = transformLine(line, exportMap);
    if (transformed !== null) body.push(transformed);
  }
  return body;
}

function renderBundle(body, exportMap) {
  const assignments = [...exportMap]
    .map(([exported, local]) => `    ${exported}: ${local}`)
    .join(",\n");
  return [
    "// Generated from packages/kernel/dist/index.js by packages/host-android/scripts/prepare-kernel.mjs.",
    "// Do not edit by hand; rebuild with `pnpm --filter @roost/host-android build`.",
    "(function (global) {",
    '  "use strict";',
    ...body.map((line) => (line.length > 0 ? `  ${line}` : "")),
    "  global.RoostKernel = {",
    assignments,
    "  };",
    "})(globalThis);",
    "",
  ].join("\n");
}

/**
 * Convert the kernel's compiled ESM source into a classic script assigning
 * `globalThis.RoostKernel`.
 * @param {string} source Compiled kernel JS (ESM).
 * @returns {{ code: string, exports: string[] }}
 */
export function wrapKernelSource(source) {
  if (typeof source !== "string" || source.trim().length === 0) {
    throw new Error("wrap: empty kernel source");
  }
  validateSelfContained(source);
  const exportMap = new Map();
  const body = transformSource(source, exportMap);
  if (exportMap.size === 0) throw new Error("wrap: kernel source has no exports");
  return { code: renderBundle(body, exportMap), exports: [...exportMap.keys()] };
}

function buildKernelDist() {
  const tsc = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tsc)) {
    if (existsSync(kernelDist)) return;
    throw new Error("kernel dist missing and local typescript not found; run `pnpm install && pnpm build`");
  }
  const result = spawnSync(process.execPath, [tsc, "-p", join(kernelDir, "tsconfig.json")], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error(`kernel build failed with exit code ${result.status}`);
}

/**
 * Build kernel dist, wrap it and write the Android asset.
 * @returns {{ outputFile: string, bytes: number, exports: string[] }}
 */
export function build() {
  buildKernelDist();
  const source = readFileSync(kernelDist, "utf8");
  const { code, exports } = wrapKernelSource(source);
  mkdirSync(dirname(outputFile), { recursive: true });
  writeFileSync(outputFile, code, "utf8");
  return { outputFile, bytes: Buffer.byteLength(code, "utf8"), exports };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const info = build();
    process.stdout.write(
      `host-android: wrote ${info.outputFile} (${info.bytes} bytes, exports: ${info.exports.join(", ")})\n`,
    );
  } catch (error) {
    process.stderr.write(`host-android build failed: ${error.message}\n`);
    process.exit(1);
  }
}
