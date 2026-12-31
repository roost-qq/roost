#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lintDocs } from "./lib-docs-lint.mjs";

const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REQUIRED_FIELDS = ["id", "title", "lang", "type", "status", "updated", "summary"];
const ROOT_PAIRS = [
  ["README.md", "README.en.md"],
  ["CONTRIBUTING.md", "CONTRIBUTING.en.md"],
];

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

function isEnglish(file) {
  return file.split(/[\\/]/).pop().endsWith(".en.md");
}

function parseFrontMatter(text) {
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---", 4);
  if (end === -1) return null;
  const data = {};
  for (const line of text.slice(4, end).split("\n")) {
    const match = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    data[match[1]] = value;
  }
  return data;
}

function fieldLine(text, field) {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => new RegExp(`^${field}\\s*:`).test(line));
  return index === -1 ? 1 : index + 1;
}

function checkRootPairs(ctx) {
  for (const [zh, en] of ROOT_PAIRS) {
    for (const name of [zh, en]) {
      if (!existsSync(join(ctx.root, name))) {
        ctx.violations.push(`${name}:1 缺少根文档配对文件（${zh} ↔ ${en}）`);
      }
    }
  }
}

function checkPairing(ctx, files) {
  const set = new Set(files);
  for (const file of files) {
    const counterpart = isEnglish(file)
      ? file.slice(0, -".en.md".length) + ".md"
      : file.slice(0, -".md".length) + ".en.md";
    if (set.has(counterpart) || existsSync(counterpart)) continue;
    const missing = isEnglish(file) ? "中文" : "英文";
    ctx.violations.push(`${rel(ctx.root, file)}:1 缺少配对的${missing}文档 ${rel(ctx.root, counterpart)}`);
  }
}

function validateFields(ctx, file, fm) {
  const missing = REQUIRED_FIELDS.filter((field) => !fm[field]);
  if (missing.length > 0) {
    ctx.violations.push(`${rel(ctx.root, file)}:1 front-matter 缺少必填字段: ${missing.join(", ")}`);
  }
}

function validateLang(ctx, file, text, fm) {
  const expected = isEnglish(file) ? "en" : "zh-CN";
  if (fm.lang !== expected) {
    ctx.violations.push(`${rel(ctx.root, file)}:${fieldLine(text, "lang")} lang 必须为 ${expected}（当前 ${JSON.stringify(fm.lang)}）`);
  }
}

function validateEnglishId(ctx, file, text, fm) {
  if (!isEnglish(file)) return;
  const zhFile = file.slice(0, -".en.md".length) + ".md";
  if (!existsSync(zhFile)) return;
  const zhFm = parseFrontMatter(readFileSync(zhFile, "utf8"));
  if (!zhFm?.id) return;
  if (fm.id === zhFm.id) return;
  if (fm.id === `${zhFm.id}-EN`) return;
  ctx.violations.push(
    `${rel(ctx.root, file)}:${fieldLine(text, "id")} 英文文档 id 必须为中文 id "${zhFm.id}" 或 "${zhFm.id}-EN"（当前 ${JSON.stringify(fm.id)}）`,
  );
}

function checkDocFrontMatter(ctx, files) {
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const fm = parseFrontMatter(text);
    if (!fm) {
      ctx.violations.push(`${rel(ctx.root, file)}:1 缺少 YAML front-matter`);
      continue;
    }
    validateFields(ctx, file, fm);
    validateLang(ctx, file, text, fm);
    validateEnglishId(ctx, file, text, fm);
  }
}

function collectDocFiles(root) {
  const docsDir = join(root, "docs");
  const codemap = join(docsDir, "CODEMAP.md");
  return walk(docsDir, (full) => full.endsWith(".md") && full !== codemap);
}

function collectRuleFiles(root) {
  const rulesDir = join(root, "rules");
  const rulesReadme = join(rulesDir, "README.md");
  return walk(rulesDir, (full) => full.endsWith(".md") && full !== rulesReadme);
}

export function run(root = defaultRoot) {
  const ctx = { root, violations: [] };
  checkRootPairs(ctx);
  const docs = collectDocFiles(root);
  const paired = [...docs, ...collectRuleFiles(root)];
  checkPairing(ctx, paired);
  checkDocFrontMatter(ctx, docs);
  ctx.violations.push(...lintDocs(root));
  return { name: "docs", ok: ctx.violations.length === 0, violations: ctx.violations };
}

function main() {
  const result = run();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ ok: result.ok, checks: [result] }, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write("check:docs ok\n");
  } else {
    for (const violation of result.violations) process.stdout.write(`${violation}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
