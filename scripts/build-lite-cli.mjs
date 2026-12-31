#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
/**
 * Build a self-contained `lite-cli` directory: minimal transitive `@roost/*`
 * runtime closure copied from built `dist` output, no npm/pnpm install needed.
 * Usage: `node scripts/build-lite-cli.mjs [--out <dir>]` (default `dist/lite-cli`).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function parseOutArg(argv) {
  const flagIndex = argv.indexOf("--out");
  const inline = argv.find((arg) => arg.startsWith("--out="));
  if (flagIndex === -1 && inline === undefined) return join(root, "dist", "lite-cli");
  const raw = flagIndex !== -1 ? argv[flagIndex + 1] : inline?.slice("--out=".length);
  if (!raw || raw.startsWith("--")) throw new Error("--out requires a directory path");
  return resolve(raw);
}

function assertSafeOut(out) {
  const packagesDir = join(root, "packages");
  if (out === root || out === packagesDir) throw new Error(`refusing to write lite-cli into ${out}`);
  if (out.startsWith(`${packagesDir}${sep}`)) throw new Error(`refusing to write lite-cli into packages/: ${out}`);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function collectWorkspacePackages() {
  const packagesDir = join(root, "packages");
  const map = new Map();
  for (const dir of readdirSync(packagesDir).sort()) {
    const pkgDir = join(packagesDir, dir);
    const pkgFile = join(pkgDir, "package.json");
    if (!statSync(pkgDir).isDirectory() || !existsSync(pkgFile)) continue;
    const pkg = readJson(pkgFile);
    map.set(pkg.name, { dir: pkgDir, pkg });
  }
  return map;
}

function visitPackage(name, map, visited, order) {
  if (visited.has(name)) return;
  visited.add(name);
  const entry = map.get(name);
  if (!entry) throw new Error(`workspace package not found: ${name}`);
  order.push(entry);
  const deps = Object.keys(entry.pkg.dependencies ?? {})
    .filter((dep) => dep.startsWith("@roost/"))
    .sort();
  for (const dep of deps) visitPackage(dep, map, visited, order);
}

function resolveClosure(map, entryName) {
  const order = [];
  const visited = new Set();
  visitPackage(entryName, map, visited, order);
  return order.sort((a, b) => a.pkg.name.localeCompare(b.pkg.name));
}

function listFiles(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) listFiles(full, out);
    else out.push(full);
  }
  return out;
}

function copyRuntimePackage(entry, outDir) {
  const distDir = join(entry.dir, "dist");
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    throw new Error(`missing built dist for ${entry.pkg.name}; run \`pnpm build\` first`);
  }
  const target = join(outDir, "node_modules", ...entry.pkg.name.split("/"));
  mkdirSync(target, { recursive: true });
  const jsFiles = listFiles(distDir).filter((file) => file.endsWith(".js"));
  for (const file of jsFiles) {
    const dest = join(target, "dist", relative(distDir, file));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(file));
  }
  writeFileSync(join(target, "package.json"), `${JSON.stringify(entry.pkg, null, 2)}\n`, "utf8");
  const manifest = join(entry.dir, "manifest.json");
  if (existsSync(manifest)) writeFileSync(join(target, "manifest.json"), readFileSync(manifest));
  const assets = join(entry.dir, "assets");
  if (existsSync(assets) && statSync(assets).isDirectory()) {
    for (const file of listFiles(assets)) {
      const dest = join(target, "assets", relative(assets, file));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, readFileSync(file));
    }
  }
  return jsFiles.length;
}

function entrySource() {
  return [
    "#!/usr/bin/env node",
    "// SPDX-License-Identifier: MPL-2.0",
    'import { runCli } from "./node_modules/@roost/cli/dist/cli.js";',
    "",
    "try {",
    "  const result = await runCli(process.argv.slice(2));",
    "  if (typeof result === \"number\") process.exitCode = result;",
    "} catch (error) {",
    "  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\\n`);",
    "  process.exitCode = 1;",
    "}",
    "",
  ].join("\n");
}

function readmeText(packages) {
  return [
    "roost lite-cli (zero npm install)",
    "Requires Node.js >= 24 only. No npm/pnpm install or network access to registries.",
    "",
    "Usage:",
    "  node roost.mjs --help",
    "  node roost.mjs version --json",
    "  node roost.mjs doctor --json",
    "  node roost.mjs audit --tests [--json]   (run from repository root for catalog audit)",
    "  node roost.mjs chat [--json]            (local terminal chat)",
    "  node roost.mjs run [--json]             (full QQ conversation bot)",
    "  node roost.mjs serve [--port <n>]       (local WebUI chat server)",
    "  node roost.mjs sandbox --headless       (isolated sandbox, JSON protocol)",
    "",
    "Environment configuration:",
    "  AI (required for chat and run): ROOST_AI_BASE_URL, ROOST_AI_API_KEY, ROOST_AI_MODEL",
    "  QQ (required for run):          ROOST_QQ_APP_ID, ROOST_QQ_CLIENT_SECRET",
    "  Optional: ROOST_DATA_DIR, ROOST_OWNERS, ROOST_ADMINS, ROOST_GROUP_DEFAULT_ENABLED,",
    "            ROOST_CHAT_BOT_ID, ROOST_SYSTEM_PROMPT, ROOST_AI_TIMEOUT_MS,",
    "            ROOST_AI_MAX_RETRIES, ROOST_READY_TIMEOUT_MS",
    "",
    `Bundled workspace packages (${packages.length}):`,
    ...packages.map((entry) => `  ${entry.pkg.name}@${entry.pkg.version}`),
    "",
  ].join("\n");
}

function dirBytes(dir) {
  let total = 0;
  for (const file of listFiles(dir)) total += statSync(file).size;
  return total;
}

export function buildLiteCli(outPath) {
  const out = resolve(outPath);
  assertSafeOut(out);
  const map = collectWorkspacePackages();
  const packages = resolveClosure(map, "@roost/cli");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const entry of packages) copyRuntimePackage(entry, out);
  writeFileSync(join(out, "package.json"), `${JSON.stringify({ name: "roost-lite-cli", private: true, type: "module", version: "0.1.0" }, null, 2)}\n`, "utf8");
  writeFileSync(join(out, "roost.mjs"), entrySource(), "utf8");
  writeFileSync(join(out, "README.txt"), readmeText(packages), "utf8");
  const bytes = dirBytes(out);
  return { out, packages: packages.map((entry) => entry.pkg.name), files: listFiles(out).length, bytes };
}

function main() {
  const out = parseOutArg(process.argv.slice(2));
  const result = buildLiteCli(out);
  process.stdout.write(`lite-cli built: ${result.out} (${result.packages.length} packages, ${result.files} files, ${result.bytes} bytes)\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`build:lite failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
