#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const docsDir = join(root, "docs");
const outFile = join(docsDir, "index.json");

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".md")) out.push(full);
  }
  return out;
}

function parseFrontMatter(text) {
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---", 4);
  if (end === -1) return null;
  const data = {};
  for (const line of text.slice(4, end).split("\n")) {
    const m = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.startsWith("[") && value.endsWith("]")) {
      value = value.slice(1, -1).split(",").map((v) => v.trim().replace(/^"|"$/g, "")).filter(Boolean);
    } else if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    data[m[1]] = value;
  }
  return data;
}

function build() {
  const entries = [];
  for (const file of walk(docsDir)) {
    if (file === outFile) continue;
    const text = readFileSync(file, "utf8");
    const fm = parseFrontMatter(text);
    if (!fm || !fm.id) continue;
    entries.push({
      id: fm.id,
      title: fm.title ?? "",
      lang: fm.lang ?? "zh-CN",
      type: fm.type ?? "reference",
      status: fm.status ?? "active",
      updated: fm.updated ?? "",
      tags: Array.isArray(fm.tags) ? fm.tags : [],
      summary: fm.summary ?? "",
      related: Array.isArray(fm.related) ? fm.related : [],
      path: relative(root, file).replace(/\\/g, "/"),
      hash: createHash("sha256").update(text).digest("hex"),
    });
  }
  entries.sort((a, b) => (a.id === b.id ? a.lang.localeCompare(b.lang) : a.id.localeCompare(b.id)));
  return JSON.stringify({ generatedBy: "scripts/gen-docs-index.mjs", docs: entries }, null, 2) + "\n";
}

const content = build();
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(outFile, "utf8");
  } catch {
    /* missing file counts as mismatch */
  }
  if (current !== content) {
    console.error("check:gen failed: docs/index.json is out of date; run `pnpm gen:docs-index`");
    process.exit(1);
  }
  console.log("docs/index.json is up to date");
} else {
  writeFileSync(outFile, content, "utf8");
  console.log("wrote docs/index.json");
}
