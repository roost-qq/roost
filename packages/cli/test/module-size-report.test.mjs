// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { formatCliOutput, run, runReport } from "../../../scripts/check-module-size.mjs";

function withTempRoot(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-module-size-report-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writePackage(root, packageDir, files, manifest) {
  const pkgRoot = join(root, "packages", packageDir);
  mkdirSync(join(pkgRoot, "src"), { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ dependencies: {} }), "utf8");
  if (manifest !== undefined) {
    writeFileSync(join(pkgRoot, "manifest.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest), "utf8");
  }
  for (const [name, text] of Object.entries(files)) {
    const file = join(pkgRoot, "src", name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, "utf8");
  }
}

function writePackageShell(root, packageDir) {
  const pkgRoot = join(root, "packages", packageDir);
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ dependencies: {} }), "utf8");
}

function writeBaseline(root, baseline) {
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "scripts", "budget-baseline.json"), JSON.stringify(baseline), "utf8");
}

function sourceLines(count, prefix = "v") {
  return `${Array.from({ length: count }, (_, index) => `const ${prefix}${index} = ${index};`).join("\n")}\n`;
}

function exportsSource(count) {
  return `${Array.from({ length: count }, (_, index) => `export const e${index} = ${index};`).join(" ")}\n`;
}

function reportRows(report) {
  return report.slice(1);
}

function rowFor(report, packageDir) {
  const row = reportRows(report).find((line) => line.includes(` ${packageDir} `));
  assert.ok(row, `report must contain a row for ${packageDir}:\n${report.join("\n")}`);
  return row;
}

test("report lists packages by ascending src room with real line, file and export counts", () => {
  withTempRoot((root) => {
    writeBaseline(root, {});
    writePackage(root, "kernel", {
      "index.ts": `export const a = 1;\nexport const b = 2;\nexport function c() {}\n${sourceLines(6, "k")}`,
      "sub/extra.ts": sourceLines(6, "x"),
    });
    writePackage(root, "alpha", { "index.ts": `export const a = 1;\n${sourceLines(99, "a")}` });
    writePackage(root, "beta", { "index.ts": `${sourceLines(50, "b")}` });
    writePackage(root, "gamma", { "index.ts": `export const g = 1;\n${sourceLines(99, "g")}` });
    const { result, report } = runReport({ root, baseBaseline: {} });
    assert.deepEqual(result, { name: "module-size", ok: true, violations: [] });
    assert.match(report[0], /^模块预算报表/);
    assert.deepEqual(reportRows(report).map((line) => line.trim().split(/\s+/)[0]), ["kernel", "alpha", "gamma", "beta"]);
    assert.match(rowFor(report, "kernel"), /src\s+15\/1200\(\+1185\)\s+files 2\/12\(\+10\)\s+exports 3\/30\(\+27\)$/);
    assert.match(rowFor(report, "alpha"), /src\s+100\/2000\(\+1900\)\s+files 1\/12\(\+11\)\s+exports 1\/30\(\+29\)$/);
    assert.match(rowFor(report, "gamma"), /src\s+100\/2000\(\+1900\)\s+files 1\/12\(\+11\)\s+exports 1\/30\(\+29\)$/);
    assert.match(rowFor(report, "beta"), /src\s+50\/2000\(\+1950\)\s+files 1\/12\(\+11\)\s+exports 0\/30\(\+30\)$/);
  });
});

test("report marks TIGHT on line, file and export room boundaries consistent with preflight", () => {
  withTempRoot((root) => {
    writeBaseline(root, {});
    writePackage(root, "sdk", { "index.ts": sourceLines(1120, "t") });
    writePackage(root, "kernel", { "index.ts": sourceLines(1119, "n") });
    const elevenFiles = { "index.ts": "const i = 0;\n" };
    for (let index = 0; index < 10; index += 1) elevenFiles[`f${index}.ts`] = `const f${index} = ${index};\n`;
    writePackage(root, "fileone", elevenFiles);
    const tenFiles = { "index.ts": "const i = 0;\n" };
    for (let index = 0; index < 9; index += 1) tenFiles[`f${index}.ts`] = `const f${index} = ${index};\n`;
    writePackage(root, "filetwo", tenFiles);
    writePackage(root, "exptight", { "index.ts": exportsSource(28) });
    writePackage(root, "expsafe", { "index.ts": exportsSource(27) });
    const { report } = runReport({ root, baseBaseline: {} });
    assert.ok(rowFor(report, "sdk").startsWith("  [TIGHT] "), "line room == max(80, 5%) is TIGHT");
    assert.ok(rowFor(report, "kernel").startsWith("          "), "line room above tight limit is not TIGHT");
    assert.ok(rowFor(report, "fileone").startsWith("  [TIGHT] "), "file room 1 is TIGHT");
    assert.ok(rowFor(report, "filetwo").startsWith("          "), "file room 2 is not TIGHT");
    assert.ok(rowFor(report, "exptight").startsWith("  [TIGHT] "), "export room 2 is TIGHT");
    assert.ok(rowFor(report, "expsafe").startsWith("          "), "export room 3 is not TIGHT");
  });
});

test("report still prints when srcLines, exports or frozen baseline checks fail", () => {
  withTempRoot((root) => {
    writeBaseline(root, { frozen: { maxSrcLines: 5 } });
    writePackage(root, "over", { "index.ts": sourceLines(10, "o") }, { budget: { maxSrcLines: 5 } });
    writePackage(root, "expover", { "index.ts": exportsSource(3) }, { budget: { maxExports: 2 } });
    writePackage(root, "filesover", { "index.ts": "const a = 1;\n", "b.ts": "const b = 1;\n" }, { budget: { maxFiles: 1 } });
    writePackage(root, "frozen", { "index.ts": sourceLines(3, "f") }, { budget: { maxSrcLines: 8 } });
    const { result, report } = runReport({ root, baseBaseline: {} });
    assert.equal(result.ok, false);
    assert.ok(result.violations.includes("packages/over: srcLines 10 > budget 5"), result.violations.join("\n"));
    assert.ok(result.violations.includes("packages/expover: exports 3 > budget 2"), result.violations.join("\n"));
    assert.ok(result.violations.includes("packages/filesover: files 2 > budget 1"), result.violations.join("\n"));
    assert.ok(
      result.violations.includes("packages/frozen: manifest budget maxSrcLines 8 > 冻结基线 5（manifest budget 只可收紧）"),
      result.violations.join("\n"),
    );
    assert.match(rowFor(report, "over"), /src\s+10\/5\(-5\)/);
    assert.match(rowFor(report, "expover"), /exports 3\/2\(-1\)/);
    assert.match(rowFor(report, "filesover"), /files 2\/1\(-1\)/);
    assert.match(rowFor(report, "frozen"), /src\s+3\/8\(\+5\)/);
  });
});

test("CLI output keeps ok/violations lines, appends report only in human mode and leaves --json unchanged", () => {
  withTempRoot((root) => {
    writeBaseline(root, {});
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    const { result, report } = runReport({ root, baseBaseline: {} });
    const plainJson = formatCliOutput({ result, json: true });
    const jsonWithReport = formatCliOutput({ result, reportLines: report, json: true });
    assert.equal(jsonWithReport, plainJson, "--report must not alter the --json shape or bytes");
    const parsed = JSON.parse(plainJson);
    assert.deepEqual(Object.keys(parsed), ["ok", "checks"]);
    assert.deepEqual(Object.keys(parsed.checks[0]), ["name", "ok", "violations"]);

    const human = formatCliOutput({ result }).trimEnd().split("\n");
    assert.deepEqual(human, ["check:module-size ok"]);
    const withReport = formatCliOutput({ result, reportLines: report }).trimEnd().split("\n");
    assert.equal(withReport[0], "check:module-size ok");
    assert.deepEqual(withReport.slice(1), report);

    const failed = { name: "module-size", ok: false, violations: ["packages/x: boom"] };
    const failedLines = formatCliOutput({ result: failed, reportLines: ["REPORT"] }).trimEnd().split("\n");
    assert.deepEqual(failedLines, ["packages/x: boom", "REPORT"]);
  });
});

test("report tolerates missing src, missing index.ts and malformed manifests without new crashes", () => {
  withTempRoot((root) => {
    writeBaseline(root, {});
    writePackageShell(root, "nosrc");
    writePackage(root, "noindex", { "other.ts": "export const a = 1;\n" });
    writePackage(root, "badmanifest", { "index.ts": "const a = 1;\n" }, "{ not json");
    writePackage(root, "badbudget", { "index.ts": "const a = 1;\n" }, { budget: [] });
    const { result, report } = runReport({ root, baseBaseline: {} });
    assert.equal(result.ok, false);
    assert.equal(reportRows(report).some((line) => line.includes(" nosrc ")), false, "packages without src are skipped");
    assert.match(rowFor(report, "noindex"), /exports 0\/30\(\+30\)/);
    assert.match(rowFor(report, "badmanifest"), /src\s+1\/2000\(\+1999\)/);
    assert.ok(
      result.violations.some((line) => line.startsWith("packages/badmanifest/manifest.json:1 manifest.json 解析失败:")),
      result.violations.join("\n"),
    );
    assert.ok(result.violations.includes("packages/badbudget/manifest.json:1 manifest budget 必须为对象"), result.violations.join("\n"));
    assert.match(rowFor(report, "badbudget"), /src\s+1\/2000\(\+1999\)/);
  });
});

test("run() keeps its exact {name, ok, violations} return shape", () => {
  withTempRoot((root) => {
    writeBaseline(root, {});
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    const result = run({ root, baseBaseline: {} });
    assert.deepEqual(Object.keys(result), ["name", "ok", "violations"]);
    assert.deepEqual(result, { name: "module-size", ok: true, violations: [] });
    assert.deepEqual(runReport({ root, baseBaseline: {} }).result, result);
  });
});
