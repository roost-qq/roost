// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run as runL1 } from "../../../scripts/check-l1.mjs";
import { countExports, run as runModuleSize } from "../../../scripts/check-module-size.mjs";

function withTempRoot(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-checks-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writePackage(root, packageDir, files, pkgJson = { dependencies: {} }) {
  const pkgRoot = join(root, "packages", packageDir);
  mkdirSync(join(pkgRoot, "src"), { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), JSON.stringify(pkgJson), "utf8");
  for (const [name, text] of Object.entries(files)) {
    const file = join(pkgRoot, "src", name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, "utf8");
  }
}

function writeBaseline(root, baseline) {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'budget-baseline.json'), JSON.stringify(baseline), 'utf8');
}

test("check-l1 accepts allowed relative, workspace, node and depot crypto imports", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", {
      "index.ts": [
        'import { x } from "./local.js";',
        'import type { Manifest } from "@roost/sdk";',
        "export const value = x;",
      ].join("\n"),
    });
    writePackage(root, "host-node", { "index.ts": 'import { readFileSync } from "node:fs";\n' });
    writePackage(root, "depot", { "index.ts": 'import { createHash } from "node:crypto";\n' });
    writePackage(root, "cli", { "index.ts": 'import { readFile } from "node:fs/promises";\n' });
    const result = runL1({ root });
    assert.deepEqual(result, { name: "l1", ok: true, violations: [] });
  });
});

test("check-l1 rejects forbidden node built-ins and third-party imports with file and line", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", {
      "index.ts": ['const ok = 1;', 'import { readFileSync } from "node:fs";', 'import pad from "left-pad";'].join("\n"),
    });
    writePackage(root, "depot", { "index.ts": 'import { readFileSync } from "node:fs";\n' });
    const result = runL1({ root });
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((line) => line === 'packages/kernel/src/index.ts:2 node 内置模块 "node:fs" 不在包 kernel 的 L1 白名单内'));
    assert.ok(result.violations.some((line) => line === 'packages/kernel/src/index.ts:3 禁止第三方依赖导入 "left-pad"'));
    assert.ok(result.violations.some((line) => line.startsWith("packages/depot/src/index.ts:1 node 内置模块")));
  });
});

test("check-l1 checks dynamic import with second arguments and static attributes", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", {
      "index.ts": [
        'const a = import("node:fs");',
        'const b = import("node:fs", { with: { type: "json" } });',
        'import data from "left-pad" with { type: "json" };',
        'export { x } from "left-pad";',
        'import type { T } from "left-pad";',
        'import eq = require("left-pad");',
        "export const keep = [a, b, data, eq];",
      ].join("\n"),
    });
    const result = runL1({ root });
    assert.equal(result.ok, false);
    assert.equal(result.violations.length, 6, result.violations.join("\n"));
    assert.ok(result.violations.every((line) => line.startsWith("packages/kernel/src/index.ts:")));
  });
});

test("check-l1 intercepts template literal dynamic imports and require calls", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", {
      "index.ts": [
        "const name = 'fs';",
        "const a = import(`node:fs`);",
        "const b = import(`./local/${name}.js`);",
        "const c = require(`node:fs`);",
        "const d = require(name);",
      ].join("\n"),
    });
    const result = runL1({ root });
    assert.equal(result.ok, false);
    assert.equal(result.violations.length, 4, result.violations.join("\n"));
    assert.ok(result.violations.every((line) => line.includes("无法静态校验")));
    assert.ok(result.violations.some((line) => line.includes("模板字符串")));
  });
});

test("check-l1 ignores fake imports inside comments and string or template literals", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", {
      "index.ts": [
        '// import fake from "left-pad";',
        '/* export { x } from "left-pad"; const y = require("left-pad"); */',
        'const a = "import(\\"left-pad\\")";',
        "const b = `import('left-pad')`;",
        "const c = 'require(\"left-pad\")';",
        "export const keep = [a, b, c];",
      ].join("\n"),
    });
    const result = runL1({ root });
    assert.deepEqual(result, { name: "l1", ok: true, violations: [] });
  });
});

test("check-l1 reports syntax errors without dumping file contents", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", {
      "index.ts": 'import x from "left-pad";\nconst = ;\nconst secret = "do-not-echo";\n',
    });
    const result = runL1({ root });
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((line) => line.startsWith("packages/kernel/src/index.ts:2 语法解析失败:")));
    assert.ok(result.violations.every((line) => !line.includes("do-not-echo")));
  });
});

test("check-l1 allows ui-cli offline audit fs/path imports and rejects other node built-ins", () => {
  withTempRoot((root) => {
    writePackage(root, "ui-cli", {
      "audit.ts": 'import { existsSync } from "node:fs";\nimport { join } from "node:path";\nexport const ok = existsSync(join("a"));\n',
    });
    assert.equal(runL1({ root }).ok, true);
    writePackage(root, "ui-cli", {
      "audit.ts": 'import { spawn } from "node:child_process";\nexport const run = spawn;\n',
    });
    assert.equal(runL1({ root }).ok, false);
  });
});

test("check-l1 enforces workspace-only package dependencies", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", { "index.ts": "export const x = 1;\n" }, {
      dependencies: { "@roost/sdk": "workspace:*", "left-pad": "^1.0.0" },
    });
    const result = runL1({ root });
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((line) => line.includes("dependencies.left-pad 必须为 workspace:*")));
  });
});

test("countExports counts one-line and multi-line 31 exports identically", () => {
  const oneLine = Array.from({ length: 31 }, (_, index) => `export const a${index} = ${index};`).join(" ");
  const multiLine = Array.from({ length: 31 }, (_, index) => `export const a${index} = ${index};`).join("\n");
  assert.equal(countExports(oneLine), 31);
  assert.equal(countExports(multiLine), 31);
  const specifiers = Array.from({ length: 31 }, (_, index) => `a${index}`);
  assert.equal(countExports(`export { ${specifiers.join(", ")} };`), 31);
  assert.equal(countExports(`export {\n${specifiers.map((name) => `  ${name},`).join("\n")}\n};`), 31);
});

test("countExports ignores comments and strings and counts declarations, defaults and stars", () => {
  const text = [
    "// export const fake = 1;",
    'const text = "export function fake() {}";',
    "/* export { a, b } from './x.js'; */",
    "export const a = 1, b = 2;",
    "export function run() {}",
    "export class Thing {}",
    "export interface Shape {}",
    "export type Alias = string;",
    "export enum Kind { A }",
    "export namespace NS { export const inner = 1; }",
    "export * from './other.js';",
    "export { x, y } from './other.js';",
    "export default function main() {}",
  ].join("\n");
  assert.equal(countExports(text), 11);
});

test("check-module-size rejects 31 exports on one line and multi-line with actual count", () => {
  withTempRoot((root) => {
    writeBaseline(root, {});
    const oneLine = Array.from({ length: 31 }, (_, index) => `export const a${index} = ${index};`).join(" ");
    writePackage(root, "kernel", { "index.ts": oneLine });
    const result = runModuleSize({ root });
    assert.equal(result.ok, false);
    assert.deepEqual(result.violations, ["packages/kernel: exports 31 > budget 30"]);
  });
  withTempRoot((root) => {
    writeBaseline(root, {});
    const multiLine = Array.from({ length: 31 }, (_, index) => `export const a${index} = ${index};`).join("\n");
    writePackage(root, "kernel", { "index.ts": multiLine });
    const result = runModuleSize({ root });
    assert.equal(result.ok, false);
    assert.deepEqual(result.violations, ["packages/kernel: exports 31 > budget 30"]);
  });
  withTempRoot((root) => {
    writeBaseline(root, {});
    const thirty = Array.from({ length: 30 }, (_, index) => `export const a${index} = ${index};`).join(" ");
    writePackage(root, "kernel", { "index.ts": thirty });
    assert.deepEqual(runModuleSize({ root }), { name: "module-size", ok: true, violations: [] });
  });
});

test("check-module-size applies manifest budget overrides and keeps the default cap", () => {
  withTempRoot((root) => {
    writeBaseline(root, {});
    const three = Array.from({ length: 3 }, (_, index) => `export const a${index} = ${index};`).join("\n");
    writePackage(root, "kernel", { "index.ts": three });
    writeFileSync(
      join(root, "packages", "kernel", "manifest.json"),
      JSON.stringify({ budget: { maxExports: 2 } }),
      "utf8",
    );
    const lowered = runModuleSize({ root });
    assert.equal(lowered.ok, false);
    assert.deepEqual(lowered.violations, ["packages/kernel: exports 3 > budget 2"]);
  });
  withTempRoot((root) => {
    writeBaseline(root, {});
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    writeFileSync(
      join(root, "packages", "kernel", "manifest.json"),
      JSON.stringify({ budget: { maxExports: 31 } }),
      "utf8",
    );
    const raised = runModuleSize({ root });
    assert.equal(raised.ok, false);
    assert.ok(raised.violations.some((line) => line.includes("manifest budget 超默认上限 maxExports 31 > 30")));
  });
});

test("check-module-size rejects manifest budgets raised above the frozen baseline", () => {
  withTempRoot((root) => {
    writeBaseline(root, { kernel: { maxExports: 10 } });
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    writeFileSync(
      join(root, "packages", "kernel", "manifest.json"),
      JSON.stringify({ budget: { maxExports: 20 } }),
      "utf8",
    );
    const result = runModuleSize({ root });
    assert.equal(result.ok, false);
    assert.deepEqual(result.violations, [
      "packages/kernel: manifest budget maxExports 20 > 冻结基线 10（manifest budget 只可收紧）",
    ]);
  });
  withTempRoot((root) => {
    writeBaseline(root, { kernel: { maxExports: 10 } });
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    writeFileSync(
      join(root, "packages", "kernel", "manifest.json"),
      JSON.stringify({ budget: { maxExports: 10 } }),
      "utf8",
    );
    writeFileSync(
      join(root, "packages", "kernel", "manifest.json"),
      JSON.stringify({ budget: { maxExports: 10, maxFiles: 5 } }),
      "utf8",
    );
    assert.deepEqual(runModuleSize({ root }), { name: "module-size", ok: true, violations: [] });
  });
});

test("check-module-size requires a valid frozen baseline file without loosening defaults", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    const missing = runModuleSize({ root });
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.violations, [
      "scripts/budget-baseline.json:1 缺少预算冻结基线文件（manifest budget 只可收紧，禁止删除基线绕过）",
    ]);
  });
  withTempRoot((root) => {
    writeBaseline(root, {
      kernel: { maxExports: 31 },
      local: { unknownKey: 1, maxFiles: 0, maxSrcLines: "100", maxExports: 5 },
    });
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    const invalid = runModuleSize({ root });
    assert.equal(invalid.ok, false);
    assert.deepEqual(invalid.violations, [
      "scripts/budget-baseline.json:1 kernel.maxExports 31 > 默认上限 30",
      "scripts/budget-baseline.json:1 local 未知预算键 unknownKey",
      "scripts/budget-baseline.json:1 local.maxFiles 必须为正整数",
      "scripts/budget-baseline.json:1 local.maxSrcLines 必须为正整数",
    ]);
  });
  withTempRoot((root) => {
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "budget-baseline.json"), "{ not json", "utf8");
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    const broken = runModuleSize({ root });
    assert.equal(broken.ok, false);
    assert.ok(broken.violations.some((line) => line.includes("scripts/budget-baseline.json:1 预算基线解析失败")));
  });
});
