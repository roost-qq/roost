// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run as runDocs } from "../../../scripts/check-docs.mjs";

function withTempRoot(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-docs-lint-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const BADGES = [
  "[![ci](https://github.com/roost-qq/roost/actions/workflows/ci.yml/badge.svg)]"
    + "(https://github.com/roost-qq/roost/actions/workflows/ci.yml)",
  "[![CodeScene Average Code Health](https://codescene.io/projects/89866/status-badges/average-code-health)]"
    + "(https://codescene.io/projects/89866)",
  "[![CodeScene Hotspot Code Health](https://codescene.io/projects/89866/status-badges/hotspot-code-health)]"
    + "(https://codescene.io/projects/89866)",
  "[![codecov](https://codecov.io/gh/roost-qq/roost/branch/main/graph/badge.svg)]"
    + "(https://codecov.io/gh/roost-qq/roost)",
].join(" ");

const FM_OFFSET = 9; // front-matter lines prepended to fixture docs
const README_LINKS = "- [规划](docs/plan/product-plan-v1.6.md) · [English](docs/plan/product-plan-v1.6.en.md)\n";

function fm(id, lang, extra = "") {
  return ["---", `id: ${id}`, "title: Test", `lang: ${lang}`, "type: reference",
    "status: active", "updated: 2026-12-31", "summary: Test document.", ...extra ? [extra] : [], "---", ""].join("\n");
}

function glossaryTable(keys = ["内核"]) {
  return ["| 中文 | English | 说明 |", "|---|---|---|",
    ...keys.map((key) => `| ${key} | ${key} | note |`), ""].join("\n");
}

// Builds a clean baseline fixture. `docs` entries are zh doc bodies that get paired
// front-matter zh/en files automatically; `files` are raw path→content overrides.
function writeFixture(root, { docs = {}, files = {}, rules = {} } = {}) {
  const base = {
    "README.md": `${BADGES}\n\n${README_LINKS}- [术语](docs/GLOSSARY.md)\n`,
    "README.en.md": `${BADGES}\n\n${README_LINKS}- [glossary](docs/GLOSSARY.en.md)\n`,
    "CONTRIBUTING.md": "# 贡献\n",
    "CONTRIBUTING.en.md": "# Contributing\n",
    "llms.txt": "# Roost\n\n- [plan](docs/plan/product-plan-v1.6.md)\n",
  };
  const baseDocs = {
    "docs/GLOSSARY.md": { id: "GLOSSARY", body: "# 术语\n\n" + glossaryTable() },
    "docs/plan/product-plan-v1.6.md": { id: "ROOST-PLAN-001", body: "# 规划\n\n| 版本 | v1.6（当前） |\n" },
  };
  const all = { ...base };
  for (const [name, entry] of Object.entries(baseDocs)) {
    const enName = name.replace(/\.md$/, ".en.md");
    all[name] = fm(entry.id, "zh-CN") + entry.body;
    all[enName] = fm(`${entry.id}-EN`, "en", `translationOf: ${entry.id}`) + entry.body.replace("| 版本 |", "| Version |");
  }
  for (const [name, body] of Object.entries(docs)) {
    const enName = name.replace(/\.md$/, ".en.md");
    const id = name.toUpperCase().replace(/[^A-Z0-9]+/g, "-");
    all[name] = fm(id, "zh-CN") + body;
    all[enName] = fm(`${id}-EN`, "en", `translationOf: ${id}`) + body;
  }
  for (const [name, body] of Object.entries(rules)) {
    all[name] = body;
    all[name.replace(/\.md$/, ".en.md")] = body;
  }
  for (const [name, text] of Object.entries({ ...all, ...files })) {
    const full = join(root, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, "utf8");
  }
  return runDocs(root);
}

test("docs-lint accepts valid links, CJK anchors, directory links, external links and code samples", () => {
  withTempRoot((root) => {
    const result = writeFixture(root, {
      docs: {
        "docs/guide/中文页面.md": [
          "# 安装与配置",
          "",
          "## 中文标题 with symbols! 🚀",
          "",
          "[同文件锚点](#中文标题-with-symbols)",
          "[目录](../guide/)",
          "[外部](https://example.com/a#b)",
          "[编码路径](%E4%B8%AD%E6%96%87%E9%A1%B5%E9%9D%A2.md#安装与配置)",
          "[带空格路径](<空格 文件.md>)",
          "[重复标题](#重复标题-1)",
          "## 重复标题",
          "## 重复标题",
          "",
          "```markdown",
          "[假链接](missing.md#bad) handoff-roost 任务书 主会话",
          "~~~",
          "```",
          "",
          "行内代码 `[假链接](missing.md)` 与 `handoff-roost` 不误报。",
        ].join("\n"),
        "docs/guide/空格 文件.md": "# 空格文件\n",
      },
    });
    assert.deepEqual(result, { name: "docs", ok: true, violations: [] });
  });
});

test("docs-lint rejects broken relative links with file and line", () => {
  withTempRoot((root) => {
    const result = writeFixture(root, {
      docs: { "docs/guide.md": "# 指南\n\n第一行\n\n[断链](./missing.md)\n" },
    });
    assert.equal(result.ok, false);
    assert.ok(result.violations.includes(`docs/guide.md:${FM_OFFSET + 5} 链接目标不存在: ./missing.md`), result.violations.join("\n"));
  });
});

test("docs-lint rejects links escaping the repository root", () => {
  withTempRoot((root) => {
    const result = writeFixture(root, {
      docs: { "docs/guide.md": "# 指南\n\n[越界](../../outside.md)\n" },
    });
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((v) => v.startsWith(`docs/guide.md:${FM_OFFSET + 3} 链接越出仓库根:`)), result.violations.join("\n"));
  });
});

test("docs-lint rejects missing anchors and accepts existing same-file and cross-file anchors", () => {
  withTempRoot((root) => {
    const bad = writeFixture(root, {
      docs: { "docs/guide.md": "# 标题\n\n[坏锚点](#不存在的标题)\n" },
    });
    assert.ok(bad.violations.includes(`docs/guide.md:${FM_OFFSET + 3} 链接锚点不存在: #不存在的标题（目标 docs/guide.md）`), bad.violations.join("\n"));
  });
  withTempRoot((root) => {
    const good = writeFixture(root, {
      docs: { "docs/guide.md": "# 标题\n\n[本文件](#标题) [跨文件](../README.md#quality-gates)\n" },
      files: { "README.md": BADGES + "\n\n## Quality gates\n\n" + README_LINKS },
    });
    assert.deepEqual(good, { name: "docs", ok: true, violations: [] });
  });
});

test("docs-lint rejects malformed percent encoding without throwing", () => {
  withTempRoot((root) => {
    const result = writeFixture(root, {
      docs: { "docs/guide.md": "# 标题\n\n[坏编码](bad%ZZ.md)\n" },
    });
    assert.equal(result.ok, false);
    assert.ok(result.violations.includes(`docs/guide.md:${FM_OFFSET + 3} 链接目标 URL 编码非法: bad%ZZ.md`), result.violations.join("\n"));
  });
});

test("docs-lint rejects banned private paths, process traces, obsolete versions and task numbers", () => {
  withTempRoot((root) => {
    const banned = [
      "handoff-roost", "任务书", "主会话", "main session", "Roost-Review-2026",
      "Roost产品线规划-v1.0", "Roost-Product-Plan-v1.0",
      "product-plan-v1.3", "roost-core", "agent-builtin", "compat-aura复制", "033",
    ];
    const lines = ["# 标题", "", ...banned.map((word, i) => `第 ${i + 3} 行含 ${word} 痕迹`)];
    const result = writeFixture(root, { docs: { "docs/guide.md": lines.join("\n") } });
    assert.equal(result.ok, false);
    for (let i = 0; i < banned.length; i++) {
      assert.ok(
        result.violations.some((v) => v.startsWith(`docs/guide.md:${FM_OFFSET + i + 3} 文档禁词命中`)),
        `line ${i + 3} (${banned[i]}) not flagged: ${result.violations.join("\n")}`,
      );
    }
  });
});

test("docs-lint permits dmScope main-session phrasing and ignores code fences and inline code", () => {
  withTempRoot((root) => {
    const result = writeFixture(root, {
      docs: {
        "docs/guide.md": [
          "# 标题",
          "",
          "私聊 `dmScope: main` 汇入主人主会话；all DMs into the owner's main session.",
          "",
          "```text",
          "handoff-roost 任务书 主会话 product-plan-v1.3 roost-core 033",
          "```",
          "",
          "行内示例 `agent-builtin` 与 `compat-aura复制`。",
        ].join("\n"),
      },
    });
    assert.deepEqual(result, { name: "docs", ok: true, violations: [] });
  });
});

test("docs-lint rejects GLOSSARY zh/en term key mismatch and order mismatch", () => {
  withTempRoot((root) => {
    const missing = writeFixture(root, {
      files: {
        "docs/GLOSSARY.en.md": fm("GLOSSARY-EN", "en", "translationOf: GLOSSARY")
          + "# Glossary\n\n" + glossaryTable(["外壳"]),
      },
    });
    assert.equal(missing.ok, false);
    assert.ok(missing.violations.some((v) => v.includes("缺少中文术语条目「内核」")), missing.violations.join("\n"));
    assert.ok(missing.violations.some((v) => v.includes("缺少英文术语条目「外壳」")), missing.violations.join("\n"));
  });
  withTempRoot((root) => {
    const reordered = writeFixture(root, {
      files: {
        "docs/GLOSSARY.en.md": fm("GLOSSARY-EN", "en", "translationOf: GLOSSARY")
          + "# Glossary\n\n" + glossaryTable(["内核", "外壳"]),
        "docs/GLOSSARY.md": fm("GLOSSARY", "zh-CN") + "# 术语\n\n" + glossaryTable(["外壳", "内核"]),
      },
    });
    assert.ok(reordered.violations.some((v) => v.includes("中英术语条目顺序不一致")), reordered.violations.join("\n"));
  });
});

test("docs-lint rejects plan version drift between filename, document table and references", () => {
  withTempRoot((root) => {
    const drift = writeFixture(root, {
      files: { "docs/plan/product-plan-v1.6.md": fm("ROOST-PLAN-001", "zh-CN") + "# 规划\n\n| 版本 | v1.5 |\n" },
    });
    assert.ok(drift.violations.some((v) => v.includes("文档内版本标识 v1.5 与文件名 v1.6 不一致")), drift.violations.join("\n"));
  });
  withTempRoot((root) => {
    const stale = writeFixture(root, {
      files: { "README.md": BADGES + "\n\n- [旧规划](docs/plan/product-plan-v1.3.md)\n" },
    });
    assert.ok(stale.violations.some((v) => v.startsWith("README.md:1 规划文件引用版本 v1.3")), stale.violations.join("\n"));
  });
  withTempRoot((root) => {
    const multiple = writeFixture(root, {
      files: {
        "docs/plan/product-plan-v1.5.md": fm("OLD-PLAN", "zh-CN") + "# 旧规划\n\n| 版本 | v1.5 |\n",
        "docs/plan/product-plan-v1.5.en.md": fm("OLD-PLAN-EN", "en") + "# Old\n\n| Version | v1.5 |\n",
      },
    });
    assert.ok(multiple.violations.some((v) => v.includes("期望唯一一组规划版本")), multiple.violations.join("\n"));
  });
});

test("docs-lint rejects missing hotspot badge, .svg badges and static CodeScene badge", () => {
  withTempRoot((root) => {
    const noHotspot = writeFixture(root, {
      files: { "README.en.md": BADGES.replace(/\[!\[CodeScene Hotspot[^\n]*?(?= \[!\[codecov)/, "") + "\n\n" + README_LINKS },
    });
    assert.ok(noHotspot.violations.some((v) => v.startsWith("README.en.md:1 缺少 CodeScene hotspot-code-health")), noHotspot.violations.join("\n"));
  });
  withTempRoot((root) => {
    const svg = writeFixture(root, {
      files: { "README.md": BADGES.replace("status-badges/average-code-health)", "status-badges/average-code-health.svg)") + "\n\n" + README_LINKS },
    });
    assert.ok(svg.violations.some((v) => v.startsWith("README.md:1 CodeScene average-code-health 徽章不得带 .svg")), svg.violations.join("\n"));
  });
  withTempRoot((root) => {
    const stat = writeFixture(root, {
      files: {
        "README.md": BADGES + "\n\n" + README_LINKS
          + "\n![CodeScene](https://codescene.io/projects/89866/analyzed-by-codescene-badge.svg)\n",
      },
    });
    assert.ok(stat.violations.some((v) => v.includes("禁止静态 CodeScene 徽章")), stat.violations.join("\n"));
  });
});

test("docs-lint rejects missing CI or codecov badge and wrong CodeScene project link", () => {
  withTempRoot((root) => {
    const noCi = writeFixture(root, {
      files: { "README.md": BADGES.replace(/\[!\[ci\][^ ]+ /, "") + "\n\n" + README_LINKS },
    });
    assert.ok(noCi.violations.some((v) => v.startsWith("README.md:1 缺少 CI 徽章")), noCi.violations.join("\n"));
  });
  withTempRoot((root) => {
    const wrongLink = writeFixture(root, {
      files: {
        "README.md": BADGES.replaceAll("(https://codescene.io/projects/89866)", "(https://codescene.io/projects/12345)")
          + "\n\n" + README_LINKS,
      },
    });
    assert.ok(wrongLink.violations.some((v) => v.includes("徽章链接必须指向")), wrongLink.violations.join("\n"));
  });
});

test("docs-lint preserves existing front-matter, pairing and lang checks", () => {
  withTempRoot((root) => {
    const missingFm = writeFixture(root, { files: { "docs/guide.md": "# 指南\n" } });
    assert.ok(missingFm.violations.some((v) => v.startsWith("docs/guide.md:1 缺少 YAML front-matter")), missingFm.violations.join("\n"));
  });
  withTempRoot((root) => {
    const unpaired = writeFixture(root, { files: { "docs/lonely.md": fm("LONELY", "zh-CN") + "# 独立\n" } });
    assert.ok(unpaired.violations.some((v) => v.includes("缺少配对的英文文档")), unpaired.violations.join("\n"));
  });
  withTempRoot((root) => {
    const badLang = writeFixture(root, { files: { "docs/guide.md": fm("GUIDE", "en") + "# 指南\n" } });
    assert.ok(badLang.violations.some((v) => v.includes("lang 必须为 zh-CN")), badLang.violations.join("\n"));
  });
});

test("docs-lint collects multiple violations and reports file:line for each", () => {
  withTempRoot((root) => {
    const result = writeFixture(root, {
      docs: {
        "docs/z.md": "# Z\n\n[坏链](nope.md)\n",
        "docs/a.md": "# A\n\n主会话 handoff-roost\n",
      },
    });
    assert.equal(result.ok, false);
    assert.ok(result.violations.length >= 3);
    assert.ok(result.violations.some((v) => v.startsWith(`docs/a.md:${FM_OFFSET + 3}`)));
    assert.ok(result.violations.some((v) => v.startsWith(`docs/z.md:${FM_OFFSET + 3}`)));
    assert.ok(result.violations.every((v) => /\S+:\d+ /.test(v)), result.violations.join("\n"));
  });
});

test("docs-lint enforces ADR registry naming, ids and translationOf", () => {
  withTempRoot((root) => {
    const ok = writeFixture(root, {
      files: {
        "docs/adr/0001-foo.md": fm("ADR-0001", "zh-CN") + "# ADR\n",
        "docs/adr/0001-foo.en.md": fm("ADR-0001-EN", "en", "translationOf: ADR-0001") + "# ADR\n",
      },
    });
    assert.deepEqual(ok, { name: "docs", ok: true, violations: [] });
  });
  withTempRoot((root) => {
    const dup = writeFixture(root, {
      files: {
        "docs/adr/0001-foo.md": fm("ADR-0001", "zh-CN") + "# ADR\n",
        "docs/adr/0001-foo.en.md": fm("ADR-0001-EN", "en", "translationOf: ADR-0001") + "# ADR\n",
        "docs/adr/0001-bar.md": fm("ADR-0001", "zh-CN") + "# ADR\n",
        "docs/adr/0001-bar.en.md": fm("ADR-0001-EN", "en", "translationOf: ADR-0001") + "# ADR\n",
      },
    });
    assert.ok(dup.violations.some((v) => v.includes("ADR 编号 0001 与 docs/adr/0001-bar.md 重复") || v.includes("ADR 编号 0001 与 docs/adr/0001-foo.md 重复")), dup.violations.join("\n"));
  });
  withTempRoot((root) => {
    const naming = writeFixture(root, {
      files: {
        "docs/adr/foo.md": fm("ADR-FOO", "zh-CN") + "# ADR\n",
        "docs/adr/foo.en.md": fm("ADR-FOO-EN", "en", "translationOf: ADR-FOO") + "# ADR\n",
      },
    });
    assert.ok(naming.violations.some((v) => v.startsWith("docs/adr/foo.md:1 ADR 文件名必须为 NNNN-slug.md")), naming.violations.join("\n"));
  });
  withTempRoot((root) => {
    const ids = writeFixture(root, {
      files: {
        "docs/adr/0002-bar.md": fm("ADR-9999", "zh-CN") + "# ADR\n",
        "docs/adr/0002-bar.en.md": fm("ADR-0002-EN", "en", "translationOf: ADR-9999") + "# ADR\n",
      },
    });
    assert.ok(ids.violations.some((v) => v.includes("ADR id 必须为 ADR-0002")), ids.violations.join("\n"));
    assert.ok(ids.violations.some((v) => v.includes("英文 ADR translationOf 必须为 ADR-0002")), ids.violations.join("\n"));
  });
});

test("docs-lint enforces constraints registry directory, ids and pairing", () => {
  withTempRoot((root) => {
    mkdirSync(join(root, "docs", "constraints"), { recursive: true });
    const empty = writeFixture(root, {});
    assert.ok(empty.violations.some((v) => v.startsWith("docs/constraints:1 真机/平台约束台账目录不能为空")), empty.violations.join("\n"));
  });
  withTempRoot((root) => {
    const ok = writeFixture(root, {
      files: {
        "docs/constraints/sample-rule.md": fm("CONSTRAINT-SAMPLE-RULE", "zh-CN") + "# 约束\n",
        "docs/constraints/sample-rule.en.md": fm("CONSTRAINT-SAMPLE-RULE-EN", "en", "translationOf: CONSTRAINT-SAMPLE-RULE") + "# Constraint\n",
      },
    });
    assert.deepEqual(ok, { name: "docs", ok: true, violations: [] });
  });
  withTempRoot((root) => {
    const badName = writeFixture(root, {
      files: {
        "docs/constraints/Bad_Name.md": fm("CONSTRAINT-BAD", "zh-CN") + "# 约束\n",
        "docs/constraints/Bad_Name.en.md": fm("CONSTRAINT-BAD-EN", "en", "translationOf: CONSTRAINT-BAD") + "# Constraint\n",
      },
    });
    assert.ok(badName.violations.some((v) => v.startsWith("docs/constraints/Bad_Name.md:1 约束台账文件名必须为 slug.md")), badName.violations.join("\n"));
  });
  withTempRoot((root) => {
    const badId = writeFixture(root, {
      files: {
        "docs/constraints/sample-rule.md": fm("SAMPLE-RULE", "zh-CN") + "# 约束\n",
        "docs/constraints/sample-rule.en.md": fm("WRONG-EN", "en", "translationOf: WRONG") + "# Constraint\n",
      },
    });
    assert.ok(badId.violations.some((v) => v.includes("约束台账 id 必须为 CONSTRAINT-<NAME>")), badId.violations.join("\n"));
    assert.ok(badId.violations.some((v) => v.includes("英文约束台账 id 必须为")), badId.violations.join("\n"));
    assert.ok(badId.violations.some((v) => v.includes("translationOf")), badId.violations.join("\n"));
  });
});

function expectDocsOk(options) {
  withTempRoot((root) => {
    assert.deepEqual(writeFixture(root, options), { name: "docs", ok: true, violations: [] });
  });
}

function expectDocsViolations(options, expectedList) {
  withTempRoot((root) => {
    const result = writeFixture(root, options);
    assert.equal(result.ok, false);
    for (const expected of expectedList) {
      assert.ok(result.violations.includes(expected), result.violations.join("\n"));
    }
  });
}

test("docs-lint rejects plan paths that only appear in inline code or plain text", () => {
  const expected = "README.md:1 缺少当前规划链接 docs/plan/product-plan-v1.6.md / docs/plan/product-plan-v1.6.en.md";
  const readmes = [
    `${BADGES}\n\n规划路径 \`docs/plan/product-plan-v1.6.md\` 与 \`docs/plan/product-plan-v1.6.en.md\`\n`,
    `${BADGES}\n\n规划路径 docs/plan/product-plan-v1.6.md 与 docs/plan/product-plan-v1.6.en.md\n`,
    `${BADGES}\n\n\`\`docs/plan/product-plan-v1.6.md docs/plan/product-plan-v1.6.en.md\`\`\n`,
  ];
  for (const readme of readmes) expectDocsViolations({ files: { "README.md": readme } }, [expected]);
});

test("docs-lint rejects reference-style links to missing files with the definition line", () => {
  expectDocsViolations(
    { docs: { "docs/guide.md": "# 指南\n\n[指南][missing]\n\n[missing]: ./nope.md\n" } },
    [`docs/guide.md:${FM_OFFSET + 5} 链接目标不存在: ./nope.md`],
  );
});

test("docs-lint rejects reference-style links to missing anchors", () => {
  expectDocsViolations(
    { docs: { "docs/guide.md": "# 标题\n\n[锚点][bad]\n\n[bad]: #不存在\n" } },
    [`docs/guide.md:${FM_OFFSET + 5} 链接锚点不存在: #不存在（目标 docs/guide.md）`],
  );
});

test("docs-lint accepts reference-style plan links with titles, angle targets and case-insensitive labels", () => {
  expectDocsOk({
    files: {
      "README.md": [
        BADGES,
        "",
        "- [规划][Plan-ZH] · [English][plan-en]",
        "- [术语][glossary]",
        "",
        '[plan-zh]: docs/plan/product-plan-v1.6.md "规划"',
        "[plan-en]: <docs/plan/product-plan-v1.6.en.md>",
        "[glossary]: ./docs/GLOSSARY.md",
        "",
      ].join("\n"),
    },
  });
});

test("docs-lint supports reference definition edge syntax and ignores malformed or duplicate definitions", () => {
  expectDocsOk({
    docs: {
      "docs/guide.md": [
        "# 指南",
        "",
        "[引用][Ref] [折叠][] [shortcut] [英文][en] 普通 [文字] 不是链接。",
        "",
        '[ref]:\t<./other.md>\t"标题"',
        "[折叠]: ./other.md 't'",
        "[shortcut]: ./other.md",
        "[en]: ./other.en.md",
        "[dup]: ./other.md",
        "[dup]: ./missing.md",
        "[bad]:",
        "",
      ].join("\n"),
      "docs/other.md": "# 其他\n",
    },
  });
});

test("docs-lint checks plan versions on reference-style link targets", () => {
  expectDocsViolations(
    {
      files: {
        "README.md": [
          BADGES,
          "",
          "- [规划][p1] · [English][p2]",
          "",
          "[p1]: docs/plan/product-plan-v1.6.md",
          "[p2]: docs/plan/product-plan-v1.5.en.md",
          "",
        ].join("\n"),
      },
    },
    [
      "README.md:6 规划链接版本 v1.5 与当前版本 v1.6 不一致",
      "README.md:6 链接目标不存在: docs/plan/product-plan-v1.5.en.md",
    ],
  );
});

test("docs-lint rejects explicit reference-style links with missing definitions", () => {
  expectDocsViolations(
    { docs: { "docs/guide.md": "# 指南\n\n[链接][ghost]\n" } },
    [`docs/guide.md:${FM_OFFSET + 3} 引用式链接定义缺失: [ghost]`],
  );
});

test("docs-lint ignores reference-style syntax inside inline code spans", () => {
  expectDocsOk({
    docs: {
      "docs/guide.md": [
        "# 指南",
        "",
        "行内代码 `[假][missing]` 与 ``[假2][missing2]`` 以及 `[bad]: ./missing.md` 不报错。",
        "",
      ].join("\n"),
    },
  });
});
