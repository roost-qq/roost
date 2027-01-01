// SPDX-License-Identifier: MPL-2.0
// Mechanical documentation consistency rules for scripts/check-docs.mjs.
// Pure Node built-ins only; every check takes an injectable root for fixture tests.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "coverage", "build",
  ".pnpm", ".turbo", ".cache", ".venv", ".workbuddy-ai",
]);

const CODESCENE_PROJECT = "89866";
const CODESCENE_BASE = `https://codescene.io/projects/${CODESCENE_PROJECT}/status-badges/`;
const BADGE_RE = /\[!\[[^\]]*\]\(([^)]+)\)\]\(([^)]+)\)/g;
const REQUIRED_BADGES = [
  { label: "CI 徽章", include: "github.com/roost-qq/roost/actions/workflows/ci.yml/badge.svg" },
  { label: "codecov 徽章", include: "codecov.io/gh/roost-qq/roost/branch/main/graph/badge.svg" },
];

// Exact phrases permitted by product semantics (plan §5.12 `dmScope: main` merges all
// private chats into the owner's main session). Bare "主会话" / "main session" remain forbidden.
const PERMITTED_PHRASES = ["主人主会话", "owner's main session"];

// Banned private/process traces and obsolete versions/terms. Patterns are anchored to
// exact tokens so normal prose (e.g. "会话" or "主文") is not matched.
export const BANNED_PATTERNS = [
  { label: "私有过程目录", pattern: /handoff-roost/ },
  { label: "过程口吻", pattern: /任务书/ },
  { label: "过程口吻", pattern: /主会话/ },
  { label: "过程口吻", pattern: /\bmain session\b/i },
  { label: "审查草稿名", pattern: /Roost-Review-/ },
  { label: "旧规划文件名", pattern: /Roost产品线规划-v1\.0|Roost-Product-Plan-v1\.0/ },
  { label: "旧版本", pattern: /product-plan-v1\.3/ },
  { label: "旧术语", pattern: /roost-core|agent-builtin|compat-aura复制/ },
  { label: "内部任务号", pattern: /(?<![0-9A-Za-z._-])033(?![0-9A-Za-z._-])/ },
];

function toPosix(path) {
  return path.replace(/\\/g, "/");
}

function relPath(root, file) {
  return toPosix(relative(root, file));
}

function safeRead(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function walkTextDocs(dir, out) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(name)) walkTextDocs(full, out);
    } else if (name.endsWith(".md") || name === "llms.txt") {
      out.push(full);
    }
  }
}

export function collectTextDocs(root) {
  const out = [];
  walkTextDocs(root, out);
  return out;
}

function blankComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, " "));
}

function blankInlineCode(line) {
  return line.replace(/`{1,}[^`]*`{1,}/g, (span) => span.replace(/[^\n]/g, " "));
}

// Fenced code blocks (``` and ~~~, including indented fences) stay blanked while
// headings inside prose remain available for anchor extraction.
function fenceFreeLines(text) {
  const lines = blankComments(text).split("\n");
  let fence = null;
  return lines.map((line) => {
    if (fence) {
      const close = new RegExp(`^\\s{0,3}${fence.char}{${fence.len},}\\s*$`);
      if (close.test(line)) fence = null;
      return "";
    }
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      fence = { char: open[1][0], len: open[1].length };
      return "";
    }
    return line;
  });
}

// Prose lines with HTML comments, fenced blocks and inline code blanked;
// line count and numbering are preserved.
export function proseLines(text) {
  return fenceFreeLines(text).map(blankInlineCode);
}

// GitHub-style heading slug: lowercase, keep Unicode letters/digits/space/hyphen/
// underscore, convert spaces to "-", collapse repeated hyphens. Duplicate headings
// receive "-1", "-2" suffixes (GitHub's rule). All produced slugs are accepted.
export function slugifyHeading(text) {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/`/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function collectHeadingSlugs(slugs, counts, line) {
  const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
  if (!heading) return;
  const base = slugifyHeading(heading[1]);
  if (!base) return;
  const n = counts.get(base) ?? 0;
  counts.set(base, n + 1);
  slugs.add(n === 0 ? base : `${base}-${n}`);
}

function collectHtmlAnchors(slugs, line) {
  for (const match of line.matchAll(/<a\b[^>]*\b(?:id|name)="([^"]+)"/gi)) {
    slugs.add(match[1]);
  }
}

export function collectAnchors(text) {
  const slugs = new Set();
  const counts = new Map();
  for (const line of fenceFreeLines(text)) {
    collectHeadingSlugs(slugs, counts, line);
    collectHtmlAnchors(slugs, line);
  }
  return slugs;
}

// Outer link may wrap an inner image (badges: [![alt](img)](link)); both are checked.
const LINK_RE = /!?\[(?:[^[\]]|\[[^\]]*\])*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const IMAGE_RE = /!\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

function extractTargets(line) {
  const targets = [];
  for (const re of [LINK_RE, IMAGE_RE]) {
    for (const match of line.matchAll(re)) {
      if (!targets.includes(match[1])) targets.push(match[1]);
    }
  }
  return targets;
}

function unwrapTarget(target) {
  return target.startsWith("<") && target.endsWith(">") ? target.slice(1, -1) : target;
}

function isExternal(target) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.startsWith("//");
}

function decodePart(raw, name, lineNo, violations) {
  try {
    return decodeURIComponent(raw);
  } catch {
    violations.push(`${name}:${lineNo} 链接目标 URL 编码非法: ${raw}`);
    return null;
  }
}

function parseLink(ctx, link) {
  const hash = link.raw.indexOf("#");
  const rawPath = hash === -1 ? link.raw : link.raw.slice(0, hash);
  const rawAnchor = hash === -1 ? "" : link.raw.slice(hash + 1);
  const decodedPath = decodePart(rawPath, link.name, link.lineNo, ctx.violations);
  const decodedAnchor = decodePart(rawAnchor, link.name, link.lineNo, ctx.violations);
  if (decodedPath === null || decodedAnchor === null) return null;
  const resolved = rawPath ? resolve(dirname(link.file), decodedPath) : link.file;
  return { decodedAnchor, resolved };
}

function isInsideRoot(root, resolved) {
  const inside = toPosix(relative(root, resolved));
  return inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside);
}

function checkAnchor(ctx, info) {
  const { anchor, name, lineNo, targetFile } = info;
  if (!anchor || !targetFile.endsWith(".md")) return;
  let slugs = ctx.anchorCache.get(targetFile);
  if (!slugs) {
    slugs = existsSync(targetFile) ? collectAnchors(safeRead(targetFile)) : new Set();
    ctx.anchorCache.set(targetFile, slugs);
  }
  if (!slugs.has(anchor)) {
    ctx.violations.push(`${name}:${lineNo} 链接锚点不存在: #${anchor}（目标 ${relPath(ctx.root, targetFile)}）`);
  }
}

function checkLink(ctx, file, lineNo, rawTarget) {
  const raw = unwrapTarget(rawTarget);
  if (isExternal(raw)) return;
  const name = relPath(ctx.root, file);
  const parsed = parseLink(ctx, { file, name, lineNo, raw });
  if (!parsed) return;
  if (!isInsideRoot(ctx.root, parsed.resolved)) {
    ctx.violations.push(`${name}:${lineNo} 链接越出仓库根: ${raw}`);
    return;
  }
  if (!existsSync(parsed.resolved)) {
    ctx.violations.push(`${name}:${lineNo} 链接目标不存在: ${raw}`);
    return;
  }
  checkAnchor(ctx, { name, lineNo, anchor: parsed.decodedAnchor, targetFile: parsed.resolved });
}

function checkFileLinks(ctx, file) {
  const lines = proseLines(safeRead(file));
  lines.forEach((line, index) => {
    for (const target of extractTargets(line)) checkLink(ctx, file, index + 1, target);
  });
}

export function checkLinks(ctx, files) {
  for (const file of files) checkFileLinks(ctx, file);
}

function bannedProbe(line, exemptions) {
  let probe = line;
  for (const phrase of PERMITTED_PHRASES) probe = probe.split(phrase).join(" ".repeat(phrase.length));
  for (const literal of exemptions) probe = probe.split(literal).join(" ".repeat(literal.length));
  return probe;
}

function checkBannedLine(ctx, info) {
  const probe = bannedProbe(info.line, info.exemptions);
  for (const { label, pattern } of BANNED_PATTERNS) {
    if (pattern.test(probe)) {
      ctx.violations.push(`${info.name}:${info.lineNo} 文档禁词命中（${label}）: ${pattern.source}`);
    }
  }
}

function checkFileBanned(ctx, file) {
  const name = relPath(ctx.root, file);
  const exemptions = [];
  const lines = proseLines(safeRead(file));
  lines.forEach((line, index) => checkBannedLine(ctx, { name, lineNo: index + 1, line, exemptions }));
}

export function checkBanned(ctx, files) {
  for (const file of files) checkFileBanned(ctx, file);
}

function isGlossaryHeaderOrSeparator(cell) {
  return !cell || /^-+$/.test(cell) || cell === "中文" || cell === "Term";
}

function glossaryKeys(file) {
  const keys = [];
  for (const line of proseLines(safeRead(file))) {
    if (!line.trim().startsWith("|")) continue;
    const cell = line.trim().replace(/^\|/, "").split("|")[0].trim();
    if (isGlossaryHeaderOrSeparator(cell)) continue;
    keys.push(cell);
  }
  return keys;
}

function findPlanFiles(root) {
  const dir = join(root, "docs", "plan");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => /^product-plan-v\d+\.\d+(?:\.en)?\.md$/.test(name)).sort();
}

function declaredPlanVersion(file) {
  for (const line of proseLines(safeRead(file)).slice(0, 35)) {
    const match = /^\|\s*(?:版本|Version)\s*\|\s*v(\d+\.\d+)/.exec(line.trim());
    if (match) return match[1];
  }
  return null;
}

function checkPlanFileVersion(ctx, name, version) {
  const declared = declaredPlanVersion(join(ctx.root, "docs", "plan", name));
  if (declared === version) return;
  const suffix = name.endsWith(".en.md") ? ".en.md" : ".md";
  ctx.violations.push(
    `docs/plan/product-plan-v${version}${suffix}:1 文档内版本标识 v${declared ?? "缺失"} 与文件名 v${version} 不一致`,
  );
}

function checkPlanRefMentions(ctx, name, text, version) {
  for (const match of text.matchAll(/product-plan-v(\d+\.\d+)(?:\.en)?\.md/g)) {
    if (match[1] !== version) {
      ctx.violations.push(`${name}:1 规划文件引用版本 v${match[1]} 与当前版本 v${version} 不一致`);
    }
  }
}

function checkPlanRefLinks(ctx, name, text, version) {
  const zh = `docs/plan/product-plan-v${version}.md`;
  const en = `docs/plan/product-plan-v${version}.en.md`;
  const required = name === "llms.txt" ? [zh] : [zh, en];
  const missing = required.filter((link) => !text.includes(link));
  if (missing.length > 0) ctx.violations.push(`${name}:1 缺少当前规划链接 ${missing.join(" / ")}`);
}

function checkPlanRefFile(ctx, name, version) {
  const file = join(ctx.root, name);
  if (!existsSync(file)) return;
  const text = safeRead(file);
  checkPlanRefMentions(ctx, name, text, version);
  checkPlanRefLinks(ctx, name, text, version);
}

export function checkPlanConsistency(ctx) {
  const plans = findPlanFiles(ctx.root);
  const versions = new Set(plans.map((name) => /^product-plan-v(\d+\.\d+)/.exec(name)[1]));
  if (versions.size !== 1) {
    ctx.violations.push(`docs/plan/:1 期望唯一一组规划版本，实际发现 ${[...versions].join(", ") || "无"}`);
    return;
  }
  const version = [...versions][0];
  for (const name of plans) checkPlanFileVersion(ctx, name, version);
  const hasPair = plans.includes(`product-plan-v${version}.md`) && plans.includes(`product-plan-v${version}.en.md`);
  if (!hasPair) ctx.violations.push(`docs/plan/:1 规划 v${version} 缺少中英配对文件`);
  for (const name of ["README.md", "README.en.md", "llms.txt"]) checkPlanRefFile(ctx, name, version);
}

function compareGlossaryKeys(ctx, zhKeys, enKeys) {
  const zhSet = new Set(zhKeys);
  const enSet = new Set(enKeys);
  for (const key of zhKeys) if (!enSet.has(key)) ctx.violations.push(`docs/GLOSSARY.en.md:1 缺少中文术语条目「${key}」`);
  for (const key of enKeys) if (!zhSet.has(key)) ctx.violations.push(`docs/GLOSSARY.md:1 缺少英文术语条目「${key}」`);
  if (zhKeys.length === enKeys.length && zhKeys.some((key, i) => key !== enKeys[i])) {
    ctx.violations.push("docs/GLOSSARY.en.md:1 中英术语条目顺序不一致");
  }
}

export function checkGlossaryConsistency(ctx) {
  const zh = join(ctx.root, "docs", "GLOSSARY.md");
  const en = join(ctx.root, "docs", "GLOSSARY.en.md");
  if (!existsSync(zh) || !existsSync(en)) {
    ctx.violations.push("docs/GLOSSARY.md:1 缺少中英术语表配对文件");
    return;
  }
  compareGlossaryKeys(ctx, glossaryKeys(zh), glossaryKeys(en));
}

function checkCodeSceneBadge(ctx, name, badges, kind) {
  const expected = `${CODESCENE_BASE}${kind}`;
  const found = badges.find((b) => b[1] === expected || b[1] === `${expected}.svg`);
  if (!found) {
    ctx.violations.push(`${name}:1 缺少 CodeScene ${kind} 动态徽章 ${expected}`);
    return;
  }
  if (found[1] !== expected) {
    ctx.violations.push(`${name}:1 CodeScene ${kind} 徽章不得带 .svg 后缀`);
    return;
  }
  const link = `https://codescene.io/projects/${CODESCENE_PROJECT}`;
  if (found[2] !== link) ctx.violations.push(`${name}:1 CodeScene ${kind} 徽章链接必须指向 ${link}`);
}

function checkOtherBadges(ctx, name, badges) {
  for (const required of REQUIRED_BADGES) {
    if (!badges.some((b) => b[1].includes(required.include))) {
      ctx.violations.push(`${name}:1 缺少 ${required.label}`);
    }
  }
}

function checkOneReadmeBadges(ctx, name) {
  const text = safeRead(join(ctx.root, name));
  if (text.includes("analyzed-by-codescene-badge.svg")) {
    ctx.violations.push(`${name}:1 禁止静态 CodeScene 徽章 analyzed-by-codescene-badge.svg`);
  }
  const badges = [...text.matchAll(BADGE_RE)];
  for (const kind of ["average-code-health", "hotspot-code-health"]) {
    checkCodeSceneBadge(ctx, name, badges, kind);
  }
  checkOtherBadges(ctx, name, badges);
}

export function checkBadges(ctx) {
  for (const name of ["README.md", "README.en.md"]) checkOneReadmeBadges(ctx, name);
}

function simpleFrontMatter(text) {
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

function listDirMd(dir) {
  if (!existsSync(dir)) return null;
  return readdirSync(dir).sort().filter((name) => name.endsWith(".md")).map((name) => join(dir, name));
}

function fmLine(text, field) {
  const index = text.split("\n").findIndex((line) => new RegExp(`^${field}\\s*:`).test(line));
  return index === -1 ? 1 : index + 1;
}

function recordAdrNumber(ctx, name, match, seenNumbers) {
  const isEn = Boolean(match[2]);
  const number = match[1];
  if (isEn) return;
  if (seenNumbers.has(number)) {
    ctx.violations.push(`${name}:1 ADR 编号 ${number} 与 ${seenNumbers.get(number)} 重复`);
    return;
  }
  seenNumbers.set(number, name);
}

function checkAdrIdentity(ctx, input) {
  const { name, text, fm, isEn, number } = input;
  const zhId = `ADR-${number}`;
  const expectedId = isEn ? `${zhId}-EN` : zhId;
  if (fm.id !== expectedId) {
    ctx.violations.push(`${name}:${fmLine(text, "id")} ADR id 必须为 ${expectedId}（当前 ${JSON.stringify(fm.id)}）`);
  }
  if (isEn && fm.translationOf !== zhId) {
    ctx.violations.push(`${name}:${fmLine(text, "translationOf")} 英文 ADR translationOf 必须为 ${zhId}`);
  }
}

function checkAdrFile(ctx, file, seenNumbers) {
  const name = relPath(ctx.root, file);
  const base = name.slice(name.lastIndexOf("/") + 1);
  const match = /^(\d{4})-[a-z0-9-]+(\.en)?\.md$/.exec(base);
  if (!match) {
    ctx.violations.push(`${name}:1 ADR 文件名必须为 NNNN-slug.md 或 NNNN-slug.en.md`);
    return;
  }
  recordAdrNumber(ctx, name, match, seenNumbers);
  const text = safeRead(file);
  const fm = simpleFrontMatter(text);
  if (!fm) return;
  checkAdrIdentity(ctx, { name, text, fm, isEn: Boolean(match[2]), number: match[1] });
}

export function checkAdrRegistry(ctx) {
  const files = listDirMd(join(ctx.root, "docs", "adr"));
  if (!files) return;
  const seenNumbers = new Map();
  for (const file of files) checkAdrFile(ctx, file, seenNumbers);
}

function checkConstraintId(ctx, input) {
  const { name, text, fm } = input;
  if (/^CONSTRAINT-[A-Z0-9-]+$/.test(fm.id ?? "")) return;
  ctx.violations.push(`${name}:${fmLine(text, "id")} 约束台账 id 必须为 CONSTRAINT-<NAME>（当前 ${JSON.stringify(fm.id)}）`);
}

function checkConstraintEnglish(ctx, input) {
  const { file, name, text, fm } = input;
  const zhFile = file.slice(0, -".en.md".length) + ".md";
  const zhFm = existsSync(zhFile) ? simpleFrontMatter(safeRead(zhFile)) : null;
  const zhId = zhFm?.id;
  if (!zhId) return;
  if (fm.id !== `${zhId}-EN`) {
    ctx.violations.push(`${name}:${fmLine(text, "id")} 英文约束台账 id 必须为 ${zhId}-EN（当前 ${JSON.stringify(fm.id)}）`);
  }
  if (fm.translationOf !== zhId) {
    ctx.violations.push(`${name}:${fmLine(text, "translationOf")} 英文约束台账 translationOf 必须为 ${zhId}`);
  }
}

function checkConstraintFile(ctx, file) {
  const name = relPath(ctx.root, file);
  const base = name.slice(name.lastIndexOf("/") + 1);
  const match = /^([a-z0-9-]+)(\.en)?\.md$/.exec(base);
  if (!match) {
    ctx.violations.push(`${name}:1 约束台账文件名必须为 slug.md 或 slug.en.md`);
    return;
  }
  const text = safeRead(file);
  const fm = simpleFrontMatter(text);
  if (!fm) return;
  if (Boolean(match[2])) checkConstraintEnglish(ctx, { file, name, text, fm });
  else checkConstraintId(ctx, { name, text, fm });
}

export function checkConstraintsRegistry(ctx) {
  const files = listDirMd(join(ctx.root, "docs", "constraints"));
  if (!files) return;
  if (files.length === 0) {
    ctx.violations.push("docs/constraints:1 真机/平台约束台账目录不能为空");
    return;
  }
  for (const file of files) checkConstraintFile(ctx, file);
}

export function lintDocs(root) {
  const ctx = { root, violations: [], anchorCache: new Map() };
  const files = collectTextDocs(root);
  checkLinks(ctx, files);
  checkBanned(ctx, files);
  checkPlanConsistency(ctx);
  checkGlossaryConsistency(ctx);
  checkBadges(ctx);
  checkAdrRegistry(ctx);
  checkConstraintsRegistry(ctx);
  return ctx.violations;
}
