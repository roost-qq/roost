#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
/**
 * Build a self-contained `lite-cli` directory: minimal transitive `@roost/*`
 * runtime closure copied from built `dist` output, no npm/pnpm install needed.
 *
 * Usage:
 *   node scripts/build-lite-cli.mjs [--out <dir>] [--force]
 *   pnpm build:lite -- --out <dir> [--force]
 *
 * Safety: all sources are validated before the output is touched. A non-empty
 * output directory is refused unless it is this tool's own artifact
 * (package.json name === "roost-lite-cli") or `--force` is given explicitly.
 * `--force` replaces an external directory's entire contents. The build writes
 * to a sibling temporary directory and switches atomically; failures leave the
 * original directory unchanged and clean up all scratch paths.
 */
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const packagesDir = join(root, "packages");
const TOOL_NAME = "roost-lite-cli";
const USAGE = "Usage: node scripts/build-lite-cli.mjs [--out <dir>] [--force]";

function normPath(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isInside(child, parent) {
  const a = normPath(child);
  const b = normPath(parent);
  return a === b || a.startsWith(`${b}${sep}`) || a.startsWith(`${b}/`);
}

function toPosix(value) {
  return value.split(sep).join("/");
}

function forbiddenTargets() {
  return [
    { path: parsePath(root).root, label: "filesystem root", exact: true },
    { path: homedir(), label: "home directory", exact: true },
    { path: root, label: "repository root", exact: true },
    { path: dirname(root), label: "a parent of the repository", ancestor: true },
    { path: packagesDir, label: "packages/" },
    { path: join(root, ".git"), label: ".git/" },
  ];
}

function matchesForbidden(out, rule) {
  if (rule.exact) return normPath(out) === normPath(rule.path);
  if (rule.ancestor) return isInside(rule.path, out);
  return isInside(out, rule.path);
}

export function assertSafeOut(outPath) {
  const out = resolve(outPath);
  for (const rule of forbiddenTargets()) {
    if (matchesForbidden(out, rule)) throw new Error(`refusing to write lite-cli into ${rule.label}: ${out}`);
  }
}

function ensureNoSymlinks(out) {
  let cursor = out;
  let existing = null;
  while (true) {
    const stat = statOrNull(cursor);
    if (stat && !existing) existing = cursor;
    if (stat?.isSymbolicLink()) throw new Error(`refusing to write lite-cli through symlink: ${out}`);
    const parent = dirname(cursor);
    if (parent === cursor) return existing;
    cursor = parent;
  }
}

function resolveOutputPath(outPath) {
  const out = resolve(outPath);
  assertSafeOut(out);
  const existing = ensureNoSymlinks(out);
  const real = join(realpathSync(existing), relative(existing, out));
  assertSafeOut(real);
  return real;
}

function isToolArtifact(file) {
  try {
    if (!lstatSync(file).isFile()) return false;
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data?.name === TOOL_NAME;
  } catch {
    return false;
  }
}

function statOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function classifyOutputDir(outPath) {
  const out = resolveOutputPath(outPath);
  const stat = statOrNull(out);
  if (!stat) return { out, kind: "absent" };
  if (stat.isSymbolicLink()) throw new Error(`refusing to write lite-cli through symlink: ${out}`);
  if (!stat.isDirectory()) throw new Error(`refusing to overwrite non-directory output: ${out}`);
  if (readdirSync(out).length === 0) return { out, kind: "empty" };
  return { out, kind: isToolArtifact(join(out, "package.json")) ? "owned" : "external" };
}

function parseOutValue(value) {
  if (!value || value.startsWith("--")) throw new Error("--out requires a directory path");
  return resolve(value);
}

function parseFlag(arg, args, index) {
  if (arg === "--force") return { force: true, next: index };
  if (arg === "--out") return { out: parseOutValue(args[index + 1]), next: index + 1 };
  if (arg.startsWith("--out=")) return { out: parseOutValue(arg.slice("--out=".length)), next: index };
  return null;
}

export function parseArgs(argv) {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  let out;
  let force = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    const parsed = parseFlag(arg, args, i);
    if (!parsed) throw new Error(`unknown argument: ${arg}\n${USAGE}`);
    if (parsed.out !== undefined) out = parsed.out;
    if (parsed.force) force = true;
    i = parsed.next;
  }
  return { out: out ?? join(root, "dist", "lite-cli"), force };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function collectWorkspacePackages(rootDir) {
  const dir = join(rootDir, "packages");
  const map = new Map();
  for (const name of readdirSync(dir).sort()) {
    const pkgDir = join(dir, name);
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

function readSource(file, options) {
  if (options.onReadFile) options.onReadFile(file);
  return readFileSync(file);
}

function collectDistFiles(entry, prefix, files, options) {
  const distDir = join(entry.dir, "dist");
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    throw new Error(`missing built dist for ${entry.pkg.name}; run \`pnpm build\` first`);
  }
  const jsFiles = listFiles(distDir).filter((file) => file.endsWith(".js"));
  if (jsFiles.length === 0) {
    throw new Error(`missing built dist JS files for ${entry.pkg.name}; run \`pnpm build\` first`);
  }
  for (const file of jsFiles) {
    files.set(`${prefix}/dist/${toPosix(relative(distDir, file))}`, readSource(file, options));
  }
  files.set(`${prefix}/package.json`, Buffer.from(`${JSON.stringify(entry.pkg, null, 2)}\n`, "utf8"));
}

function collectOptionalFiles(entry, prefix, files, options) {
  const manifest = join(entry.dir, "manifest.json");
  if (existsSync(manifest)) files.set(`${prefix}/manifest.json`, readSource(manifest, options));
  const assets = join(entry.dir, "assets");
  if (!existsSync(assets) || !statSync(assets).isDirectory()) return;
  for (const file of listFiles(assets)) {
    files.set(`${prefix}/assets/${toPosix(relative(assets, file))}`, readSource(file, options));
  }
}

export function preflightSources(options = {}) {
  const map = collectWorkspacePackages(options.rootDir ?? root);
  const packages = resolveClosure(map, options.entryName ?? "@roost/cli");
  const files = new Map();
  for (const entry of packages) {
    const prefix = toPosix(join("node_modules", ...entry.pkg.name.split("/")));
    collectDistFiles(entry, prefix, files, options);
    collectOptionalFiles(entry, prefix, files, options);
  }
  files.set("package.json", Buffer.from(`${JSON.stringify({ name: TOOL_NAME, private: true, type: "module", version: "0.1.0" }, null, 2)}\n`, "utf8"));
  files.set("roost.mjs", Buffer.from(entrySource(), "utf8"));
  files.set("README.txt", Buffer.from(readmeText(packages), "utf8"));
  return { packages, files };
}

function writeTree(dir, files, options = {}) {
  let index = 0;
  for (const [rel, content] of files) {
    if (options.onWrite) options.onWrite(rel, index);
    const dest = join(dir, ...rel.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    index += 1;
  }
}

function dirBytes(dir) {
  let total = 0;
  for (const file of listFiles(dir)) total += statSync(file).size;
  return total;
}

function scratchPath(out, prefix) {
  const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const candidate = join(dirname(out), `${basename(out)}.${prefix}-${suffix}`);
  assertSafeOut(candidate);
  return candidate;
}

function removeScratch(path, out, prefix) {
  if (!statOrNull(path)) return;
  const expectedPrefix = `${basename(out)}.${prefix}-`;
  if (dirname(path) !== dirname(out) || !basename(path).startsWith(expectedPrefix)) {
    throw new Error(`refusing to remove unexpected scratch path: ${path}`);
  }
  assertSafeOut(path);
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
}

function switchEmptyOutput(tmp, out) {
  try {
    renameSync(tmp, out);
    return;
  } catch (error) {
    if (readdirSync(out).length !== 0) throw error;
  }
  rmdirSync(out);
  try {
    renameSync(tmp, out);
  } catch (inner) {
    mkdirSync(out);
    throw inner;
  }
}

function restoreBackup(out, bak, state, error) {
  if (existsSync(out)) return;
  try {
    renameSync(bak, out);
    state.bak = null;
  } catch (restoreError) {
    throw new Error(`${error.message}; rollback of ${out} failed: ${restoreError.message}`);
  }
  throw error;
}

function switchReplacingOutput(tmp, out, state) {
  const bak = scratchPath(out, "bak");
  state.bak = bak;
  renameSync(out, bak);
  try {
    if (state.options.onSwitch) state.options.onSwitch("after-backup", { out, bak, tmp });
    renameSync(tmp, out);
  } catch (error) {
    restoreBackup(out, bak, state, error);
  }
}

function switchOutput(tmp, target, state) {
  const { out, kind } = target;
  if (kind === "absent") {
    renameSync(tmp, out);
    return;
  }
  if (kind === "empty") {
    switchEmptyOutput(tmp, out);
    return;
  }
  switchReplacingOutput(tmp, out, state);
}

function assertReplacementAllowed(target, force) {
  if (target.kind !== "external" || force) return;
  throw new Error(
    `refusing to overwrite non-empty output directory ${target.out}: ` +
    `it has no ${TOOL_NAME} package.json (not a lite-cli artifact); ` +
    `pass --force to overwrite it explicitly, or choose a new/empty directory with --out <dir>`,
  );
}

export function buildLiteCli(outPath, options = {}) {
  const target = classifyOutputDir(outPath);
  assertReplacementAllowed(target, options.force === true);
  const plan = preflightSources(options);
  const state = { bak: null, options };
  const tmp = scratchPath(target.out, "tmp");
  try {
    writeTree(tmp, plan.files, options);
    switchOutput(tmp, target, state);
    return {
      out: target.out,
      packages: plan.packages.map((entry) => entry.pkg.name),
      files: plan.files.size,
      bytes: dirBytes(target.out),
    };
  } finally {
    removeScratch(tmp, target.out, "tmp");
    if (state.bak) removeScratch(state.bak, target.out, "bak");
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const result = buildLiteCli(args.out, { force: args.force });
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
