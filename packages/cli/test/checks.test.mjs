// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
    const result = runModuleSize({ root, baseBaseline: {} });
    assert.equal(result.ok, false);
    assert.deepEqual(result.violations, ["packages/kernel: exports 31 > budget 30"]);
  });
  withTempRoot((root) => {
    writeBaseline(root, {});
    const multiLine = Array.from({ length: 31 }, (_, index) => `export const a${index} = ${index};`).join("\n");
    writePackage(root, "kernel", { "index.ts": multiLine });
    const result = runModuleSize({ root, baseBaseline: {} });
    assert.equal(result.ok, false);
    assert.deepEqual(result.violations, ["packages/kernel: exports 31 > budget 30"]);
  });
  withTempRoot((root) => {
    writeBaseline(root, {});
    const thirty = Array.from({ length: 30 }, (_, index) => `export const a${index} = ${index};`).join(" ");
    writePackage(root, "kernel", { "index.ts": thirty });
    assert.deepEqual(runModuleSize({ root, baseBaseline: {} }), { name: "module-size", ok: true, violations: [] });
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
    const lowered = runModuleSize({ root, baseBaseline: {} });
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
    const raised = runModuleSize({ root, baseBaseline: {} });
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
    const result = runModuleSize({ root, baseBaseline: {} });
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
    assert.deepEqual(runModuleSize({ root, baseBaseline: {} }), { name: "module-size", ok: true, violations: [] });
  });
});

test("check-module-size requires a valid frozen baseline file without loosening defaults", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    const missing = runModuleSize({ root, baseBaseline: {} });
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
    const invalid = runModuleSize({ root, baseBaseline: {} });
    assert.equal(invalid.ok, false);
    assert.deepEqual(invalid.violations, [
      "scripts/budget-baseline.json:1 kernel.maxExports 31 > 默认上限 30",
      "scripts/budget-baseline.json:1 local 未知预算键 unknownKey",
      "scripts/budget-baseline.json:1 local.maxFiles 必须为正整数",
      "scripts/budget-baseline.json:1 local.maxSrcLines 必须为正整数",
      "scripts/budget-baseline.json:1 冻结基线条目 local 对应包不存在（新增基线仅可登记既有包）",
    ]);
  });
  withTempRoot((root) => {
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "budget-baseline.json"), "{ not json", "utf8");
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    const broken = runModuleSize({ root, baseBaseline: {} });
    assert.equal(broken.ok, false);
    assert.ok(broken.violations.some((line) => line.includes("scripts/budget-baseline.json:1 预算基线解析失败")));
  });
});

function writePackageShell(root, packageDir) {
  const pkgRoot = join(root, "packages", packageDir);
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ dependencies: {} }), "utf8");
}

function gitRun(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("check-module-size rejects emptying the frozen baseline against a non-empty protected base", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    writePackage(root, "depot", { "index.ts": "export const b = 2;\n" });
    writeBaseline(root, {});
    const result = runModuleSize({
      root,
      baseBaseline: { kernel: { maxSrcLines: 100, maxFiles: 4, maxExports: 10 }, depot: { maxSrcLines: 80 } },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.violations, [
      "scripts/budget-baseline.json:1 冻结基线缺少既有包条目 kernel（禁止删除基线条目）",
      "scripts/budget-baseline.json:1 冻结基线缺少既有包条目 depot（禁止删除基线条目）",
    ]);
  });
});

test("check-module-size rejects deleting an existing baseline dimension", () => {
  withTempRoot((root) => {
    writePackageShell(root, "kernel");
    writeBaseline(root, { kernel: { maxSrcLines: 100, maxExports: 10 } });
    const result = runModuleSize({
      root,
      baseBaseline: { kernel: { maxSrcLines: 100, maxFiles: 4, maxExports: 10 } },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.violations, [
      "scripts/budget-baseline.json:1 冻结基线 kernel 缺少既有维度 maxFiles（禁止删除既有预算维度）",
    ]);
  });
});

test("check-module-size rejects loosening any existing baseline dimension within default caps", () => {
  const base = { kernel: { maxSrcLines: 100, maxFiles: 4, maxExports: 10 } };
  const variants = [
    { current: { kernel: { maxSrcLines: 101, maxFiles: 4, maxExports: 10 } }, message: "kernel.maxSrcLines 由 100 放宽为 101" },
    { current: { kernel: { maxSrcLines: 100, maxFiles: 5, maxExports: 10 } }, message: "kernel.maxFiles 由 4 放宽为 5" },
    { current: { kernel: { maxSrcLines: 100, maxFiles: 4, maxExports: 11 } }, message: "kernel.maxExports 由 10 放宽为 11" },
  ];
  for (const variant of variants) {
    withTempRoot((root) => {
      writePackageShell(root, "kernel");
      writeBaseline(root, variant.current);
      const result = runModuleSize({ root, baseBaseline: base });
      assert.equal(result.ok, false);
      assert.ok(result.violations.some((line) => line.includes(variant.message)), result.violations.join("\n"));
    });
  }
});

test("check-module-size rejects synchronized manifest and baseline raise against protected base", () => {
  withTempRoot((root) => {
    writePackage(root, "adapter-qq-official", { "index.ts": "export const a = 1;\n" });
    writeBaseline(root, { "adapter-qq-official": { maxSrcLines: 1500, maxFiles: 12, maxExports: 30 } });
    writeFileSync(
      join(root, "packages", "adapter-qq-official", "manifest.json"),
      JSON.stringify({ budget: { maxSrcLines: 1500 } }),
      "utf8",
    );
    const result = runModuleSize({
      root,
      baseBaseline: { "adapter-qq-official": { maxSrcLines: 1200, maxFiles: 12, maxExports: 30 } },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.violations, [
      "scripts/budget-baseline.json:1 冻结基线 adapter-qq-official.maxSrcLines 由 1200 放宽为 1500（预算基线只可收紧）",
    ]);
  });
});

test("check-module-size accepts legitimate tightening and new entries within defaults", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    writePackage(root, "ui-cli", { "index.ts": "export const b = 2;\n" });
    writeFileSync(join(root, "packages", "kernel", "manifest.json"), JSON.stringify({ budget: { maxSrcLines: 80, maxFiles: 4, maxExports: 10 } }), "utf8");
    writeFileSync(join(root, "packages", "ui-cli", "manifest.json"), JSON.stringify({ budget: { maxSrcLines: 1500 } }), "utf8");
    writeBaseline(root, {
      kernel: { maxSrcLines: 80, maxFiles: 4, maxExports: 10 },
      "ui-cli": { maxSrcLines: 1500 },
    });
    const result = runModuleSize({
      root,
      baseBaseline: { kernel: { maxSrcLines: 100, maxFiles: 4, maxExports: 10 } },
    });
    assert.deepEqual(result, { name: "module-size", ok: true, violations: [] });
  });
});

test("check-module-size rejects new baseline entries for missing packages or above defaults", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    writeBaseline(root, { ghost: { maxSrcLines: 10 } });
    const missing = runModuleSize({ root, baseBaseline: {} });
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.violations, [
      "scripts/budget-baseline.json:1 冻结基线条目 ghost 对应包不存在（新增基线仅可登记既有包）",
    ]);
  });
  withTempRoot((root) => {
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    writeBaseline(root, { kernel: { maxSrcLines: 1201 } });
    const raised = runModuleSize({ root, baseBaseline: {} });
    assert.equal(raised.ok, false);
    assert.deepEqual(raised.violations, [
      "scripts/budget-baseline.json:1 kernel.maxSrcLines 1201 > 默认上限 1200",
    ]);
  });
});

test("check-module-size fails closed when the protected base cannot be read", () => {
  withTempRoot((root) => {
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    writeBaseline(root, {});
    const notGit = runModuleSize({ root });
    assert.equal(notGit.ok, false);
    assert.ok(
      notGit.violations.some((line) => line.includes("无法读取受保护基线（不是 git 仓库或 git 不可用）")),
      notGit.violations.join("\n"),
    );
  });
  withTempRoot((root) => {
    writePackage(root, "kernel", { "index.ts": "export const a = 1;\n" });
    writeBaseline(root, {});
    const thrown = runModuleSize({
      root,
      loadBaseBaseline: () => {
        throw new Error("boom");
      },
    });
    assert.equal(thrown.ok, false);
    assert.ok(thrown.violations.some((line) => line.includes("受保护基线（注入）读取失败: boom")), thrown.violations.join("\n"));
    const malformed = runModuleSize({ root, loadBaseBaseline: () => "{ not json" });
    assert.ok(malformed.violations.some((line) => line.includes("受保护基线（注入）解析失败")), malformed.violations.join("\n"));
    const nonObject = runModuleSize({ root, loadBaseBaseline: () => "[]" });
    assert.ok(nonObject.violations.some((line) => line.includes("受保护基线（注入）必须为对象")), nonObject.violations.join("\n"));
    const nonText = runModuleSize({ root, loadBaseBaseline: () => null });
    assert.ok(nonText.violations.some((line) => line.includes("加载器未返回文本")), nonText.violations.join("\n"));
  });
});

test("check-module-size validates protected base entries before comparing", () => {
  withTempRoot((root) => {
    writePackageShell(root, "kernel");
    writePackageShell(root, "local");
    writeBaseline(root, { kernel: { maxExports: 10 }, local: { maxFiles: 5 } });
    const result = runModuleSize({
      root,
      baseBaseline: {
        kernel: { maxExports: 31 },
        local: { unknownKey: 1, maxFiles: 0 },
      },
    });
    assert.equal(result.ok, false);
    assert.ok(result.violations.includes("scripts/budget-baseline.json:1 受保护基线（注入）kernel.maxExports 31 > 默认上限 30"));
    assert.ok(result.violations.includes("scripts/budget-baseline.json:1 受保护基线（注入）local 未知预算键 unknownKey"));
    assert.ok(result.violations.includes("scripts/budget-baseline.json:1 受保护基线（注入）local.maxFiles 必须为正整数"));
  });
});

test("check-module-size reads protected base baseline from git default branch and explicit refs", () => {
  withTempRoot((root) => {
    gitRun(root, ["init", "-q", "-b", "main"]);
    writePackageShell(root, "kernel");
    writeBaseline(root, { kernel: { maxSrcLines: 100 } });
    gitRun(root, ["add", "-A"]);
    gitRun(root, ["-c", "user.name=Roost", "-c", "user.email=roost@example.com", "commit", "-q", "-m", "init"]);
    gitRun(root, ["checkout", "-q", "-b", "feat"]);
    writeBaseline(root, { kernel: { maxSrcLines: 150 } });
    const loosened = runModuleSize({ root, env: {} });
    assert.equal(loosened.ok, false);
    assert.deepEqual(loosened.violations, [
      "scripts/budget-baseline.json:1 冻结基线 kernel.maxSrcLines 由 100 放宽为 150（预算基线只可收紧）",
    ]);
    const missingRef = runModuleSize({ root, env: {}, baseRef: "does-not-exist" });
    assert.equal(missingRef.ok, false);
    assert.ok(missingRef.violations.some((line) => line.includes("受保护基线引用 does-not-exist 不存在")), missingRef.violations.join("\n"));
    writeBaseline(root, { kernel: { maxSrcLines: 80 } });
    const tightened = runModuleSize({ root, env: {} });
    assert.deepEqual(tightened, { name: "module-size", ok: true, violations: [] });
    const explicitMain = runModuleSize({ root, env: {}, baseRef: "main" });
    assert.deepEqual(explicitMain, { name: "module-size", ok: true, violations: [] });
  });
});
