// SPDX-License-Identifier: MPL-2.0
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

const root = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const packagesDir = resolve(root, "packages");

function resolveWorkspaceSource(specifier) {
  if (!specifier.startsWith("@roost/")) return null;
  const packageName = specifier.slice("@roost/".length);
  if (!packageName || packageName.includes("/")) return null;
  const candidate = resolve(packagesDir, packageName, "src", "index.ts");
  return existsSync(candidate) ? pathToFileURL(candidate).href : null;
}

function resolveRelativeTs(specifier, parentURL) {
  if (!parentURL || !parentURL.startsWith("file:")) return null;
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  if (!specifier.endsWith(".js")) return null;
  const parentPath = fileURLToPath(parentURL);
  if (!parentPath.endsWith(".ts")) return null;
  const candidate = new URL(`${specifier.slice(0, -3)}.ts`, parentURL);
  return existsSync(fileURLToPath(candidate)) ? candidate.href : null;
}

/**
 * Node's strip-only TypeScript mode does not support constructor parameter
 * properties. The kernel uses one (`constructor(private readonly parent?: ...)`);
 * rewrite the simple single-parameter form in place without changing line count.
 */
function rewriteParameterProperties(source) {
  if (!source.includes("constructor(private")) return source;
  return source.replace(
    /constructor\(\s*((?:(?:private|public|protected|readonly)\s+)+)([A-Za-z_$][\w$]*)(\??\s*:\s*[^)]+)\)\s*\{\s*\}/g,
    (_match, _modifiers, name, type) => `constructor(${name}${type}) { this.${name} = ${name}; }`,
  );
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const workspace = resolveWorkspaceSource(specifier);
    if (workspace) return { url: workspace, shortCircuit: true };
    const relative = resolveRelativeTs(specifier, context.parentURL);
    if (relative) return { url: relative, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return nextLoad(url, context);
    const source = readFileSync(fileURLToPath(url), "utf8");
    if (!source.includes("constructor(private")) return nextLoad(url, context);
    return { format: "module-typescript", source: rewriteParameterProperties(source), shortCircuit: true };
  },
});
