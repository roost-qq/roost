// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeOut, buildLiteCli, classifyOutputDir, parseArgs, preflightSources } from "../../../scripts/build-lite-cli.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "..", "..", "..");
const buildScript = join(root, "scripts", "build-lite-cli.mjs");
const linkType = process.platform === "win32" ? "junction" : "dir";

function withTemp(fn) {
  const base = mkdtempSync(join(tmpdir(), "roost-lite-build-"));
  try {
    return fn(base);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
}

function makeFixture(base) {
  const ws = join(base, "ws");
  const pkgs = [
    { name: "@roost/cli", deps: { "@roost/kernel": "workspace:*" }, dist: "cli.js" },
    { name: "@roost/kernel", deps: {}, dist: "index.js", manifest: true, assets: true },
  ];
  for (const pkg of pkgs) {
    const dir = join(ws, "packages", pkg.name.split("/").pop());
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: pkg.name, version: "0.1.0", ...(pkg.deps ? { dependencies: pkg.deps } : {}) }, null, 2)}\n`, "utf8");
    writeFileSync(join(dir, "dist", pkg.dist), `// ${pkg.name}\n`, "utf8");
    if (pkg.manifest) writeFileSync(join(dir, "manifest.json"), '{"name":"fixture"}\n', "utf8");
    if (pkg.assets) {
      mkdirSync(join(dir, "assets"), { recursive: true });
      writeFileSync(join(dir, "assets", "index.html"), "<h1>fixture</h1>\n", "utf8");
    }
  }
  return ws;
}

function buildOptions(ws, extra = {}) {
  return { rootDir: ws, ...extra };
}

function makeOut(base, name = "out", extra = { "user.txt": "USER DATA — DO NOT DELETE\n" }) {
  const out = join(base, name);
  mkdirSync(out, { recursive: true });
  for (const [rel, text] of Object.entries(extra)) {
    const dest = join(out, ...rel.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text, "utf8");
  }
  return out;
}

function snapshot(dir) {
  const files = new Map();
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else files.set(relative(dir, full), readFileSync(full).toString("hex"));
    }
  }
  return files;
}

function siblings(path) {
  return readdirSync(dirname(path)).sort();
}

function scratchDirs(out, prefix) {
  const expected = `${basename(out)}.${prefix}-`;
  return readdirSync(dirname(out))
    .filter((name) => name.startsWith(expected))
    .map((name) => join(dirname(out), name));
}

test("classifyOutputDir distinguishes absent, empty, owned, external, file and symlink", () => withTemp((base) => {
  const target = join(base, "target");
  assert.equal(classifyOutputDir(target).kind, "absent");
  mkdirSync(target);
  assert.equal(classifyOutputDir(target).kind, "empty");
  writeFileSync(join(target, "user.txt"), "keep");
  assert.equal(classifyOutputDir(target).kind, "external");
  writeFileSync(join(target, "package.json"), '{"name":"roost-lite-cli"}\n');
  assert.equal(classifyOutputDir(target).kind, "owned");
  const file = join(base, "plain-file");
  writeFileSync(file, "data");
  assert.throws(() => classifyOutputDir(file), /non-directory output/);
  const link = join(base, "link-out");
  symlinkSync(target, link, linkType);
  assert.throws(() => classifyOutputDir(link), /symlink/);
  assert.equal(existsSync(join(target, "user.txt")), true);
}));

test("parseArgs handles --out, --out=, --force, --help, pnpm -- separator and rejects unknown args", () => {
  assert.equal(parseArgs([]).out, join(root, "dist", "lite-cli"));
  assert.equal(parseArgs([]).force, false);
  assert.deepEqual(parseArgs(["--", "--out", "custom", "--force"]), { out: resolve("custom"), force: true });
  assert.deepEqual(parseArgs(["--out=custom"]), { out: resolve("custom"), force: false });
  assert.equal(parseArgs(["--help"]).help, true);
  assert.throws(() => parseArgs(["--out"]), /--out requires a directory path/);
  assert.throws(() => parseArgs(["--out", "--force"]), /--out requires a directory path/);
  assert.throws(() => parseArgs(["--out="]), /--out requires a directory path/);
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
});

test("preflightSources reads all fixture sources into a deterministic file map", () => withTemp((base) => {
  const ws = makeFixture(base);
  const plan = preflightSources({ rootDir: ws });
  assert.deepEqual(plan.packages.map((entry) => entry.pkg.name), ["@roost/cli", "@roost/kernel"]);
  assert.equal(plan.files.size, 9);
  assert.equal(plan.files.get("package.json").toString(), `${JSON.stringify({ name: "roost-lite-cli", private: true, type: "module", version: "0.1.0" }, null, 2)}\n`);
  assert.equal(plan.files.get("node_modules/@roost/kernel/assets/index.html").toString(), "<h1>fixture</h1>\n");
  assert.equal(plan.files.has("node_modules/@roost/cli/dist/cli.js"), true);
  assert.equal(plan.files.has("node_modules/@roost/kernel/manifest.json"), true);
}));

test("non-empty external output is refused without --force and kept byte-identical", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "user-dir");
  const before = snapshot(out);
  const beforeSiblings = siblings(out);
  assert.throws(() => buildLiteCli(out, buildOptions(ws)), (error) => {
    assert.match(error.message, /refusing to overwrite non-empty output directory/);
    assert.ok(error.message.includes(out), "error names the target path");
    assert.match(error.message, /--force/);
    assert.match(error.message, /--out/);
    return true;
  });
  assert.deepEqual(snapshot(out), before);
  assert.deepEqual(siblings(out), beforeSiblings);
}));

test("--force explicitly replaces non-empty external output with a valid artifact", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "user-dir");
  const beforeSiblings = siblings(out);
  const result = buildLiteCli(out, buildOptions(ws, { force: true }));
  const actual = snapshot(out);
  assert.equal(result.out, out);
  assert.equal(result.files, actual.size);
  assert.equal(result.bytes, [...actual.values()].reduce((sum, hex) => sum + hex.length / 2, 0));
  assert.equal(existsSync(join(out, "user.txt")), false);
  assert.equal(existsSync(join(out, "roost.mjs")), true);
  assert.deepEqual(siblings(out), beforeSiblings);
}));

test("tool-owned artifact is replaced on repeat build and stale files are removed", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = join(base, "lite");
  buildLiteCli(out, buildOptions(ws));
  const first = snapshot(out);
  writeFileSync(join(out, "stale.txt"), "old artifact leftover");
  const beforeSiblings = siblings(out);
  const second = buildLiteCli(out, buildOptions(ws));
  assert.equal(second.files, first.size);
  assert.deepEqual(snapshot(out), first);
  assert.equal(existsSync(join(out, "stale.txt")), false);
  assert.deepEqual(siblings(out), beforeSiblings);
}));

test("absent and empty output directories build normally", () => withTemp((base) => {
  const ws = makeFixture(base);
  const absent = join(base, "nested", "lite");
  const first = buildLiteCli(absent, buildOptions(ws));
  assert.equal(first.files, snapshot(absent).size);
  const empty = join(base, "empty-target");
  mkdirSync(empty);
  const second = buildLiteCli(empty, buildOptions(ws));
  assert.equal(second.files, first.files);
  assert.equal(second.bytes, first.bytes);
  assert.deepEqual(snapshot(empty), snapshot(absent));
}));

test("missing dist fails before touching empty, owned or external output", () => withTemp((base) => {
  const ws = makeFixture(base);
  buildLiteCli(join(base, "good"), buildOptions(ws));
  rmSync(join(ws, "packages", "kernel", "dist"), { recursive: true, force: true });
  const empty = join(base, "empty");
  mkdirSync(empty);
  const owned = makeOut(base, "owned", { "package.json": '{"name":"roost-lite-cli"}\n', "marker.bin": "OWNED" });
  const external = makeOut(base, "external", { "user.txt": "EXTERNAL" });
  for (const [out, kind] of [[empty, "empty"], [owned, "owned"], [external, "external"]]) {
    const before = snapshot(out);
    const beforeSiblings = siblings(out);
    const options = buildOptions(ws, kind === "external" ? { force: true } : {});
    assert.throws(() => buildLiteCli(out, options), /missing built dist/, `${kind} target preflight`);
    assert.deepEqual(snapshot(out), before, `${kind} target preserved`);
    assert.deepEqual(siblings(out), beforeSiblings, `${kind} no scratch left`);
  }
}));

test("unreadable dist source fails preflight and preserves target", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "out");
  const before = snapshot(out);
  const beforeSiblings = siblings(out);
  assert.throws(() => buildLiteCli(out, buildOptions(ws, {
    force: true,
    onReadFile: (file) => {
      if (file.endsWith("index.js")) throw new Error("injected unreadable source");
    },
  })), /injected unreadable source/);
  assert.deepEqual(snapshot(out), before);
  assert.deepEqual(siblings(out), beforeSiblings);
}));

test("mid-write failure keeps original artifact byte-identical and cleans scratch dirs", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = join(base, "lite");
  buildLiteCli(out, buildOptions(ws));
  writeFileSync(join(out, "keep.txt"), "MUST SURVIVE");
  const before = snapshot(out);
  const beforeSiblings = siblings(out);
  assert.throws(() => buildLiteCli(out, buildOptions(ws, {
    onWrite: (_rel, index) => {
      if (index === 3) throw new Error("injected write failure");
    },
  })), /injected write failure/);
  assert.deepEqual(snapshot(out), before);
  assert.deepEqual(siblings(out), beforeSiblings);
}));

test("switch failure after backup rolls back and removes temporary and backup directories", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "lite", { "package.json": '{"name":"roost-lite-cli"}\n', "user.txt": "KEEP ME" });
  const before = snapshot(out);
  const beforeSiblings = siblings(out);
  let bakPath;
  assert.throws(() => buildLiteCli(out, buildOptions(ws, {
    onSwitch: (stage, ctx) => {
      if (stage === "after-backup") {
        bakPath = ctx.bak;
        throw new Error("injected switch failure");
      }
    },
  })), (error) => {
    assert.match(error.message, /injected switch failure/);
    assert.ok(error.message.includes(out), "error names the output path");
    assert.ok(error.message.includes(bakPath), "error names the backup path");
    return true;
  });
  assert.deepEqual(snapshot(out), before);
  assert.deepEqual(siblings(out), beforeSiblings);
}));

test("replacement and rollback rename failures both fail and keep the only backup intact", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "lite", { "user.txt": "USER DATA — DO NOT DELETE\n" });
  const before = snapshot(out);
  assert.throws(() => buildLiteCli(out, buildOptions(ws, {
    force: true,
    onRename: (_from, _to, kind) => {
      if (kind === "commit" || kind === "restore") throw new Error(`injected rename ${kind} failure`);
    },
  })), (error) => {
    assert.match(error.message, /injected rename commit failure/);
    assert.match(error.message, /rollback of .* failed/);
    assert.ok(error.message.includes(out), "error names the output path");
    const baks = scratchDirs(out, "bak");
    assert.equal(baks.length, 1);
    assert.ok(error.message.includes(baks[0]), "error names the preserved backup");
    return true;
  });
  assert.equal(existsSync(out), false);
  const baks = scratchDirs(out, "bak");
  assert.equal(baks.length, 1);
  assert.deepEqual(snapshot(baks[0]), before);
  assert.deepEqual(scratchDirs(out, "tmp"), []);
}));

test("output reappearing after backup is a rollback conflict and keeps the backup", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "lite", { "user.txt": "ORIGINAL\n" });
  const before = snapshot(out);
  let bakPath;
  assert.throws(() => buildLiteCli(out, buildOptions(ws, {
    force: true,
    onSwitch: (stage, ctx) => {
      if (stage !== "after-backup") return;
      bakPath = ctx.bak;
      mkdirSync(out);
      writeFileSync(join(out, "foreign.txt"), "FOREIGN\n", "utf8");
    },
  })), (error) => {
    assert.match(error.message, /reappeared with unexpected content/);
    assert.ok(error.message.includes(out), "error names the output path");
    assert.ok(error.message.includes(bakPath), "error names the backup path");
    return true;
  });
  assert.equal(readFileSync(join(out, "foreign.txt"), "utf8"), "FOREIGN\n");
  assert.equal(existsSync(join(out, "roost.mjs")), false);
  assert.deepEqual(snapshot(bakPath), before);
  assert.deepEqual(scratchDirs(out, "tmp"), []);
}));

test("replacement conflict triggered by injected commit failure keeps the backup", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "lite", { "user.txt": "ORIGINAL\n" });
  const before = snapshot(out);
  let bakPath;
  assert.throws(() => buildLiteCli(out, buildOptions(ws, {
    force: true,
    onSwitch: (stage, ctx) => {
      if (stage !== "after-backup") return;
      bakPath = ctx.bak;
      mkdirSync(out);
      writeFileSync(join(out, "intruder.txt"), "INTRUDER\n", "utf8");
      throw new Error("injected switch failure");
    },
  })), (error) => {
    assert.match(error.message, /injected switch failure/);
    assert.match(error.message, /reappeared with unexpected content/);
    assert.ok(error.message.includes(bakPath));
    return true;
  });
  assert.equal(readFileSync(join(out, "intruder.txt"), "utf8"), "INTRUDER\n");
  assert.deepEqual(snapshot(bakPath), before);
}));

test("new output missing roost.mjs fails verification and keeps the backup", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "lite", { "user.txt": "ORIGINAL\n" });
  const before = snapshot(out);
  let bakPath;
  assert.throws(() => buildLiteCli(out, buildOptions(ws, {
    force: true,
    onSwitch: (stage, ctx) => {
      if (stage !== "after-commit") return;
      bakPath = ctx.bak;
      rmSync(join(out, "roost.mjs"));
    },
  })), (error) => {
    assert.match(error.message, /failed verification/);
    assert.match(error.message, /missing artifact file: roost\.mjs/);
    assert.ok(error.message.includes(out), "error names the output path");
    assert.ok(error.message.includes(bakPath), "error names the backup path");
    return true;
  });
  assert.equal(existsSync(join(out, "roost.mjs")), false);
  assert.deepEqual(snapshot(bakPath), before);
  assert.deepEqual(scratchDirs(out, "tmp"), []);
}));

test("corrupted backup is not restored, fails and stays at the reported backup path", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "lite", {
    "package.json": '{"name":"roost-lite-cli"}\n',
    "roost.mjs": "old entry\n",
    "user.txt": "ORIGINAL\n",
  });
  let bakPath;
  assert.throws(() => buildLiteCli(out, buildOptions(ws, {
    onSwitch: (stage, ctx) => {
      if (stage !== "after-backup") return;
      bakPath = ctx.bak;
      rmSync(join(bakPath, "roost.mjs"));
      throw new Error("injected switch failure");
    },
  })), (error) => {
    assert.match(error.message, /injected switch failure/);
    assert.match(error.message, /rollback failed \(backup .* does not match the original contents\)/);
    assert.ok(error.message.includes(out), "error names the output path");
    assert.ok(error.message.includes(bakPath), "error names the backup path");
    return true;
  });
  assert.equal(existsSync(out), false);
  assert.equal(existsSync(join(bakPath, "roost.mjs")), false);
  assert.equal(readFileSync(join(bakPath, "user.txt"), "utf8"), "ORIGINAL\n");
  assert.deepEqual(scratchDirs(out, "tmp"), []);
}));

test("scratch cleanup failure does not mask the primary error or delete the preserved backup", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "lite", { "user.txt": "ORIGINAL\n" });
  const before = snapshot(out);
  const cleanupPrefixes = [];
  assert.throws(() => buildLiteCli(out, buildOptions(ws, {
    force: true,
    onRename: (_from, _to, kind) => {
      if (kind === "commit" || kind === "restore") throw new Error("injected double rename failure");
    },
    onRemoveScratch: (_path, prefix) => {
      cleanupPrefixes.push(prefix);
      if (prefix === "tmp") throw new Error("injected cleanup failure");
    },
  })), (error) => {
    assert.match(error.message, /injected double rename failure/);
    assert.match(error.message, /scratch cleanup also failed: injected cleanup failure/);
    assert.ok(error.message.includes(out), "error names the output path");
    return true;
  });
  assert.deepEqual(cleanupPrefixes, ["tmp"]);
  const baks = scratchDirs(out, "bak");
  assert.equal(baks.length, 1);
  assert.deepEqual(snapshot(baks[0]), before);
}));

test("successful replacement removes temporary and backup scratch after verification", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "lite", { "user.txt": "OLD\n" });
  const cleanupPrefixes = [];
  const result = buildLiteCli(out, buildOptions(ws, {
    force: true,
    onRemoveScratch: (_path, prefix) => cleanupPrefixes.push(prefix),
  }));
  assert.equal(result.out, out);
  assert.equal(existsSync(join(out, "roost.mjs")), true);
  assert.equal(existsSync(join(out, "user.txt")), false);
  assert.deepEqual(cleanupPrefixes, ["bak"]);
  assert.deepEqual(scratchDirs(out, "bak"), []);
  assert.deepEqual(scratchDirs(out, "tmp"), []);
}));

test("preserved backup from a failed replacement is not removed by a later successful build", () => withTemp((base) => {
  const ws = makeFixture(base);
  const out = makeOut(base, "lite", { "user.txt": "ORIGINAL\n" });
  const before = snapshot(out);
  assert.throws(() => buildLiteCli(out, buildOptions(ws, {
    force: true,
    onRename: (_from, _to, kind) => {
      if (kind === "commit" || kind === "restore") throw new Error("injected double rename failure");
    },
  })), /rollback of .* failed/);
  const baks = scratchDirs(out, "bak");
  assert.equal(baks.length, 1);
  const preserved = baks[0];
  buildLiteCli(out, buildOptions(ws, { force: true }));
  assert.equal(existsSync(join(out, "roost.mjs")), true);
  assert.deepEqual(snapshot(preserved), before);
}));

test("existing regular file target is refused without deletion or truncation", () => withTemp((base) => {
  const ws = makeFixture(base);
  const file = join(base, "plain-file");
  writeFileSync(file, "DO NOT TRUNCATE");
  const beforeSiblings = siblings(file);
  assert.throws(() => buildLiteCli(file, buildOptions(ws, { force: true })), /non-directory output/);
  assert.equal(readFileSync(file, "utf8"), "DO NOT TRUNCATE");
  assert.deepEqual(siblings(file), beforeSiblings);
}));

test("dangerous paths are rejected consistently for relative, absolute and --force forms", () => withTemp((base) => {
  const dangerous = [
    root,
    `${root}${sep}`,
    join(root, "packages"),
    join(root, "packages", "ui-cli", "lite-out"),
    join(root, ".git"),
    dirname(root),
    parsePath(root).root,
    homedir(),
    join(root, "packages", "..", "packages", "kernel"),
    relative(process.cwd(), join(root, "packages")),
  ];
  for (const target of dangerous) {
    assert.throws(() => assertSafeOut(target), /refusing to write/, target);
    assert.throws(() => buildLiteCli(target, { force: true }), /refusing to write/, target);
  }
}));

test("symlink output path is refused and its target is untouched", () => withTemp((base) => {
  const ws = makeFixture(base);
  const victim = makeOut(base, "victim");
  const before = snapshot(victim);
  const link = join(base, "link");
  symlinkSync(victim, link, linkType);
  assert.throws(() => buildLiteCli(link, buildOptions(ws, { force: true })), /symlink/);
  const parentLink = join(base, "parent-link");
  symlinkSync(base, parentLink, linkType);
  assert.throws(() => buildLiteCli(join(parentLink, "victim"), buildOptions(ws, { force: true })), /symlink/);
  assert.deepEqual(snapshot(victim), before);
}));

test("package.json ownership check rejects wrong name and malformed JSON", () => withTemp((base) => {
  const ws = makeFixture(base);
  for (const [index, content] of ['{"name":"other-tool"}', "{not json"].entries()) {
    const out = makeOut(base, `fake-${index}`, { "package.json": content });
    const before = snapshot(out);
    assert.throws(() => buildLiteCli(out, buildOptions(ws)), /not a lite-cli artifact/);
    assert.deepEqual(snapshot(out), before);
  }
}));

test("CLI refuses external output, honors --force and prints compatible summary", () => withTemp((base) => {
  const out = makeOut(base, "cli-out");
  const before = snapshot(out);
  const beforeSiblings = siblings(out);
  const run = (args) => spawnSync(process.execPath, [buildScript, ...args], { encoding: "utf8", timeout: 30_000 });
  const refused = run(["--", "--out", out]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /build:lite failed: refusing to overwrite non-empty output directory/);
  assert.ok(refused.stderr.includes(out));
  assert.match(refused.stderr, /--force/);
  assert.deepEqual(snapshot(out), before);
  assert.deepEqual(siblings(out), beforeSiblings);
  const forced = run(["--", "--out", out, "--force"]);
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, /^lite-cli built: .* \(\d+ packages, \d+ files, \d+ bytes\)\r?\n$/);
  assert.equal(existsSync(join(out, "roost.mjs")), true);
  assert.deepEqual(siblings(out), beforeSiblings);
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--force/);
}));
