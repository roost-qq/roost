#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { API, flattenDiagnosticMessage } from "typescript/sync";
import { SyntaxKind } from "typescript/ast";

const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

function walk(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function rel(root, file) {
  return relative(root, file).replace(/\\/g, "/");
}

function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

function findLine(text, needle) {
  const index = text.indexOf(needle);
  return index === -1 ? 1 : lineAt(text, index);
}

const NODE_ALLOWLIST = {
  "host-node": "all",
  cli: "all",
  depot: new Set(["node:crypto"]),
  "ui-cli": new Set(["node:fs", "node:path"]),
  // ui-web (030): HTTP/SSE/static server needs a minimal Node built-ins allowlist
  // (node:http server, node:fs static assets, node:path sandboxing, node:url
  // import.meta URL resolution, node:os sandbox temp dirs). Everything else
  // keeps going through @roost/runtime.
  "ui-web": new Set(["node:http", "node:fs", "node:path", "node:url", "node:os"]),
};

function isNodeAllowed(packageDir, specifier) {
  const allowlist = NODE_ALLOWLIST[packageDir];
  if (allowlist === undefined) return false;
  if (allowlist === "all") return true;
  return allowlist.has(specifier);
}

function checkSpecifier(packageDir, specifier) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) return null;
  if (specifier.startsWith("@roost/")) return null;
  if (specifier.startsWith("node:")) {
    return isNodeAllowed(packageDir, specifier)
      ? null
      : `node 内置模块 "${specifier}" 不在包 ${packageDir} 的 L1 白名单内`;
  }
  return `禁止第三方依赖导入 "${specifier}"`;
}

function checkDependencies(root, packageDir, violations) {
  const file = join(root, "packages", packageDir, "package.json");
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch (error) {
    violations.push(`${rel(root, file)}:1 package.json 解析失败: ${error.message}`);
    return;
  }
  const deps = pkg.dependencies ?? {};
  if (typeof deps !== "object" || Array.isArray(deps)) {
    violations.push(`${rel(root, file)}:1 dependencies 必须为对象`);
    return;
  }
  for (const [name, value] of Object.entries(deps)) {
    if (value === "workspace:*") continue;
    const line = findLine(text, `"${name}"`);
    violations.push(`${rel(root, file)}:${line} dependencies.${name} 必须为 workspace:*（当前 ${JSON.stringify(value)}）`);
  }
}

function nodeLine(sourceFile, node) {
  const pos = node.getStart(sourceFile);
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function literalText(node) {
  if (!node) return null;
  if (node.kind === SyntaxKind.StringLiteral) return node.text;
  return null;
}

function isTemplateLiteral(node) {
  return node.kind === SyntaxKind.NoSubstitutionTemplateLiteral || node.kind === SyntaxKind.TemplateExpression;
}

function checkLiteralArgument(input) {
  const { sourceFile, node, label, violations, path } = input;
  const arg = node.arguments && node.arguments[0];
  if (!arg) {
    violations.push(`${path}:${nodeLine(sourceFile, node)} ${label} 缺少说明符参数，无法静态校验`);
    return;
  }
  if (isTemplateLiteral(arg)) {
    violations.push(`${path}:${nodeLine(sourceFile, arg)} ${label} 说明符使用模板字符串，无法静态校验`);
    return;
  }
  const text = literalText(arg);
  if (text === null) {
    violations.push(`${path}:${nodeLine(sourceFile, arg)} ${label} 说明符不是字符串字面量，无法静态校验`);
    return;
  }
  const reason = checkSpecifier(input.packageDir, text);
  if (reason) violations.push(`${path}:${nodeLine(sourceFile, arg)} ${reason}`);
}

function checkDynamicImport(input) {
  checkLiteralArgument({ ...input, label: "动态 import" });
}

function checkRequireCall(input) {
  checkLiteralArgument({ ...input, label: "require" });
}

function checkImportEquals(input) {
  const { node, sourceFile, violations, path, packageDir } = input;
  const ref = node.moduleReference;
  if (!ref || ref.kind !== SyntaxKind.ExternalModuleReference) return;
  const expr = ref.expression;
  const text = literalText(expr);
  if (text === null) {
    violations.push(`${path}:${nodeLine(sourceFile, node)} import = require 说明符不是字符串字面量，无法静态校验`);
    return;
  }
  const reason = checkSpecifier(packageDir, text);
  if (reason) violations.push(`${path}:${nodeLine(sourceFile, node)} ${reason}`);
}

function checkImportType(input) {
  const { node, sourceFile, violations, path, packageDir } = input;
  const argument = node.argument;
  const literal = argument && argument.kind === SyntaxKind.LiteralType ? argument.literal : argument;
  const text = literalText(literal);
  if (text === null) {
    violations.push(`${path}:${nodeLine(sourceFile, node)} import 类型表达式说明符不是字符串字面量，无法静态校验`);
    return;
  }
  const reason = checkSpecifier(packageDir, text);
  if (reason) violations.push(`${path}:${nodeLine(sourceFile, node)} ${reason}`);
}

function checkModuleSpecifier(input) {
  const { node, sourceFile, violations, path, packageDir } = input;
  const specifier = node.moduleSpecifier;
  if (!specifier) return;
  const text = literalText(specifier);
  if (text === null) {
    violations.push(`${path}:${nodeLine(sourceFile, specifier)} 模块说明符不是字符串字面量，无法静态校验`);
    return;
  }
  const reason = checkSpecifier(packageDir, text);
  if (reason) violations.push(`${path}:${nodeLine(sourceFile, specifier)} ${reason}`);
}

function checkCallExpression(input) {
  const expression = input.node.expression;
  if (!expression) return;
  if (expression.kind === SyntaxKind.ImportKeyword) {
    checkDynamicImport(input);
    return;
  }
  if (expression.kind !== SyntaxKind.Identifier) return;
  if (expression.text === "require") checkRequireCall(input);
}

function visitNode(input) {
  const { node, sourceFile } = input;
  if (node.kind === SyntaxKind.ImportDeclaration || node.kind === SyntaxKind.ExportDeclaration) {
    checkModuleSpecifier(input);
  } else if (node.kind === SyntaxKind.ImportEqualsDeclaration) {
    checkImportEquals(input);
  } else if (node.kind === SyntaxKind.ImportType) {
    checkImportType(input);
  } else if (node.kind === SyntaxKind.CallExpression) {
    checkCallExpression(input);
  }
  node.forEachChild((child) => visitNode({ ...input, node: child, sourceFile }));
}

function syntaxViolations(input) {
  const { api, text, file, path } = input;
  let output;
  try {
    output = api.transpileModule(text, { reportDiagnostics: true, fileName: file });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`${path}:1 语法解析失败: ${message}`];
  }
  const diagnostics = (output.diagnostics ?? []).filter((item) => item.category === 1);
  return diagnostics.slice(0, 3).map((item) => {
    const pos = typeof item.pos === "number" ? item.pos : 0;
    const message = flattenDiagnosticMessage(item);
    return `${path}:${lineAt(text, pos)} 语法解析失败: ${message}`;
  });
}

function checkSourceFile(input) {
  const { api, root, packageDir, file, violations } = input;
  const text = readFileSync(file, "utf8");
  const path = rel(root, file);
  violations.push(...syntaxViolations({ api, text, file, path }));
  let retained;
  try {
    retained = api.createSourceFile(file, text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    violations.push(`${path}:1 源码解析失败: ${message}`);
    return;
  }
  try {
    const sourceFile = retained.sourceFile;
    visitNode({ node: sourceFile, sourceFile, api, path, packageDir, violations });
  } finally {
    if (typeof retained.dispose === "function") retained.dispose();
  }
}

function listPackageDirs(root) {
  const packagesDir = join(root, "packages");
  if (!existsSync(packagesDir)) return [];
  return readdirSync(packagesDir)
    .filter((name) => statSync(join(packagesDir, name)).isDirectory())
    .sort();
}

export function run(options = {}) {
  const root = options.root ? resolve(options.root) : defaultRoot;
  const violations = [];
  const api = new API();
  try {
    for (const packageDir of listPackageDirs(root)) {
      checkDependencies(root, packageDir, violations);
      const srcDir = join(root, "packages", packageDir, "src");
      for (const file of walk(srcDir, (full) => full.endsWith(".ts"))) {
        checkSourceFile({ api, root, packageDir, file, violations });
      }
    }
  } finally {
    api.close();
  }
  return { name: "l1", ok: violations.length === 0, violations };
}

function main() {
  const result = run();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ ok: result.ok, checks: [result] }, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write("check:l1 ok\n");
  } else {
    for (const violation of result.violations) process.stdout.write(`${violation}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
