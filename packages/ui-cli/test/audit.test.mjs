// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAudit, runAuditCli } from "../src/audit.ts";
import { CLI_COMMANDS, renderCommandsJson } from "../src/catalog.ts";
import { runCli } from "../../cli/src/cli.ts";
import { run as runCoverageSource } from "../../../scripts/check-coverage-source.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const loader = new URL("../../kernel/test/ts-loader.mjs", import.meta.url).href;
const cli = join(here, "..", "..", "cli", "src", "cli.ts");

const DEFAULT_WHEN = [
  "when:",
  "  - event: message",
  "    type: c2c",
  "    id: m1",
  '    content: "hi"',
  "    sender: u1",
  "    channel: g1",
].join("\n");

const REPLIES_EXPECT = [
  "  replies:",
  "    - segments:",
  "        - type: text",
  '          text: "hi"',
  "      channel: g1",
].join("\n");

const FIXTURE_CATALOG = [
  {
    command: "alpha",
    summary: "Fixture command",
    usage: "roost alpha [--json]",
    options: ["--json"],
    tests: [{ file: "packages/cli/test/fixture.test.mjs", name: "fixture alpha test" }],
  },
];

function runRoost(args, cwd = root, env = process.env) {
  return spawnSync(process.execPath, ["--import", loader, cli, ...args], { encoding: "utf8", cwd, env });
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-audit-"));
  try {
    const result = fn(dir);
    if (result && typeof result.then === "function") {
      return result.finally(() => rmSync(dir, { recursive: true, force: true }));
    }
    rmSync(dir, { recursive: true, force: true });
    return result;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function captureIo(fn) {
  let out = "";
  let err = "";
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk) => {
    out += String(chunk);
    return true;
  };
  process.stderr.write = (chunk) => {
    err += String(chunk);
    return true;
  };
  try {
    const code = await fn();
    return { code, out, err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function scenarioText(input) {
  const lines = [
    `id: ${input.id}`,
    `module: ${input.module ?? "adapter-qq-official"}`,
    `title: ${input.title ?? "fixture"}`,
    "given:",
    `  platform: ${input.platform ?? "qq-official"}`,
    "  appId: test-app",
    "  modules:",
    "    - echo",
    input.when ?? DEFAULT_WHEN,
  ];
  if (input.expectInline !== undefined) {
    lines.push(`expect: ${input.expectInline}`);
  } else {
    lines.push("expect:", input.expect ?? "  silent: true");
  }
  lines.push("");
  return lines.join("\n");
}

function writeValidWorkspace(dir, options = {}) {
  const catalog = options.catalog ?? FIXTURE_CATALOG;
  mkdirSync(join(dir, "packages", "cli", "test"), { recursive: true });
  writeFileSync(
    join(dir, "packages", "cli", "test", "fixture.test.mjs"),
    'import test from "node:test";\ntest("fixture alpha test", () => {});\n',
    "utf8",
  );
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs", "commands.json"), renderCommandsJson(catalog), "utf8");
  const modDir = join(dir, "scenarios", "adapter-qq-official");
  mkdirSync(modDir, { recursive: true });
  const scenarios = [
    { id: "SC-FIX-001", category: "正常", slug: "normal", expect: REPLIES_EXPECT },
    { id: "SC-FIX-002", category: "边界", slug: "boundary", expect: REPLIES_EXPECT },
    { id: "SC-FIX-003", category: "权限拒绝/来源隔离", slug: "denied", expect: "  silent: true" },
    { id: "SC-FIX-004", category: "故障降级", slug: "degrade", expect: REPLIES_EXPECT },
    { id: "SC-FIX-005", category: "模块交互", slug: "interaction", expect: REPLIES_EXPECT },
  ];
  for (const scenario of scenarios) {
    writeFileSync(
      join(modDir, `${scenario.slug}.scenario.yaml`),
      scenarioText({ id: scenario.id, expect: scenario.expect }),
      "utf8",
    );
  }
  const rows = scenarios.map(
    (scenario) =>
      `| \`${scenario.id}\` | ${scenario.category} | \`scenarios/adapter-qq-official/${scenario.slug}.scenario.yaml\` | fixture ${scenario.slug} |`,
  );
  const readme = [
    "# Scenarios",
    "",
    "## 场景清单",
    "",
    "| id | 类别 | 文件 | 说明 |",
    "|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
  writeFileSync(join(dir, "scenarios", "README.md"), readme, "utf8");
  return catalog;
}

function addScenario(dir, input) {
  const moduleDir = input.moduleDir ?? "adapter-qq-official";
  const absDir = join(dir, "scenarios", moduleDir);
  mkdirSync(absDir, { recursive: true });
  const relFile = `scenarios/${moduleDir}/${input.slug}.scenario.yaml`;
  writeFileSync(join(absDir, `${input.slug}.scenario.yaml`), scenarioText(input), "utf8");
  const readmePath = join(dir, "scenarios", "README.md");
  const readme = readFileSync(readmePath, "utf8");
  const row = `| \`${input.id}\` | ${input.category} | \`${relFile}\` | ${input.note ?? "fixture"} |\n`;
  writeFileSync(readmePath, `${readme}${row}`, "utf8");
  return relFile;
}

function checkByName(report, name) {
  const check = report.checks.find((item) => item.name === name);
  assert.ok(check, `missing check ${name}`);
  return check;
}

function allViolations(report) {
  return report.checks.flatMap((check) => check.violations).join("\n");
}

test("roost audit --tests --json passes on the repository", () => {
  const res = runRoost(["audit", "--tests", "--json"], root);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.deepEqual(
    out.checks.map((check) => check.name),
    ["commands-catalog", "scenarios", "scenario-classes", "scenario-count"],
  );
  assert.ok(out.checks.every((check) => check.ok));
  assert.equal(out.summary.scenarios, 13);
  assert.equal(out.summary.modules, 2);
  assert.equal(out.summary.commands, CLI_COMMANDS.length);
  assert.equal(out.summary.violations, 0);
});

test("roost audit without --tests or with unknown option exits 2 with structured error", () => {
  const missing = runRoost(["audit", "--json"], root);
  assert.equal(missing.status, 2);
  const missingErr = JSON.parse(missing.stderr);
  assert.equal(missingErr.ok, false);
  assert.equal(missingErr.error.code, "ROOST-E-CLI-003");

  const plain = runRoost(["audit"], root);
  assert.equal(plain.status, 2);
  assert.match(plain.stderr, /roost audit requires --tests/);

  const unknown = runRoost(["audit", "--tests", "--bogus", "--json"], root);
  assert.equal(unknown.status, 2);
  const unknownErr = JSON.parse(unknown.stderr);
  assert.equal(unknownErr.error.code, "ROOST-E-CLI-003");
  assert.match(unknownErr.error.message, /bogus/);

  const positional = runRoost(["audit", "extra", "--tests", "--json"], root);
  assert.equal(positional.status, 2);
  assert.equal(JSON.parse(positional.stderr).error.code, "ROOST-E-CLI-003");
});

function labelMatchesCommand(label, command) {
  return label === command || label.startsWith(`${command} `);
}

function assertHelpMatchesCatalog(helpStdout) {
  const lines = helpStdout.split(/\r?\n/);
  const start = lines.indexOf("Commands:") + 1;
  const labels = lines
    .slice(start)
    .filter((line) => line.startsWith("  "))
    .map((line) => line.slice(2, 21).trim());
  for (const entry of CLI_COMMANDS) {
    assert.ok(labels.some((label) => labelMatchesCommand(label, entry.command)), `help should list ${entry.command}`);
  }
  for (const label of labels) {
    assert.ok(CLI_COMMANDS.some((entry) => labelMatchesCommand(label, entry.command)), `help should not list unknown command ${label}`);
  }
}

function checkSpecialCatalogDispatch(entry, rootDir) {
  if (entry.command === "echo") {
    const res = runRoost(["echo", "--json"], rootDir, { ...process.env, ROOST_QQ_APP_ID: "", ROOST_QQ_CLIENT_SECRET: "" });
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stderr).error.code, "ROOST-E-CLI-002");
    return true;
  }
  if (entry.command === "serve") {
    const res = runRoost(["serve", "--json"], rootDir, {
      ...process.env,
      ROOST_AI_BASE_URL: "",
      ROOST_AI_API_KEY: "",
      ROOST_AI_MODEL: "",
    });
    assert.equal(res.status, 1);
    assert.equal(JSON.parse(res.stderr).error.code, "ROOST-E-RUNTIME-001");
    return true;
  }
  if (entry.command === "sandbox") {
    // headless sandbox is fully isolated (fake provider, no real env) and
    // exits 0 on stdin EOF without listening or touching the network.
    const res = runRoost(["sandbox", "--headless", "--json"], rootDir, { ...process.env });
    assert.equal(res.status, 0);
    return true;
  }
  if (entry.command !== "run" && entry.command !== "chat") return false;
  const res = runRoost([entry.command, "--json"], rootDir, {
    ...process.env,
    ROOST_AI_BASE_URL: "",
    ROOST_AI_API_KEY: "",
    ROOST_AI_MODEL: "",
    ROOST_QQ_APP_ID: "",
    ROOST_QQ_CLIENT_SECRET: "",
  });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stderr).error.code, "ROOST-E-RUNTIME-001");
  return true;
}

async function assertCatalogEntryDispatched(entry, rootDir) {
  if (checkSpecialCatalogDispatch(entry, rootDir)) return;
  const parts = entry.command.split(" ");
  const args = entry.command === "audit" ? [...parts, "--tests", "--json"] : [...parts, "--json"];
  const result = await captureIo(() => runCli(args));
  assert.ok(!result.err.includes("ROOST-E-CLI-001"), `${entry.command} should be dispatched`);
}

test("roost help is generated from the command catalog and every command is dispatched", async () => {
  const help = runRoost(["help"], root);
  assert.equal(help.status, 0);
  assertHelpMatchesCatalog(help.stdout);
  const dataDir = mkdtempSync(join(tmpdir(), "roost-audit-data-"));
  const previous = process.env.ROOST_DATA_DIR;
  process.env.ROOST_DATA_DIR = dataDir;
  try {
    for (const entry of CLI_COMMANDS) await assertCatalogEntryDispatched(entry, root);
  } finally {
    process.exitCode = 0;
    if (previous === undefined) delete process.env.ROOST_DATA_DIR;
    else process.env.ROOST_DATA_DIR = previous;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runAudit passes on a valid fixture workspace", () => {
  withTempDir((dir) => {
    const catalog = writeValidWorkspace(dir);
    const report = runAudit({ cwd: dir, catalog });
    assert.equal(report.ok, true, allViolations(report));
    assert.deepEqual(report.summary, { scenarios: 5, modules: 1, commands: 1, violations: 0 });
  });
});

test("audit rejects empty, non-boolean and replies-only-empty expectations", () => {
  withTempDir((dir) => {
    const catalog = writeValidWorkspace(dir);
    addScenario(dir, { id: "SC-BAD-001", category: "边界", slug: "empty-expect", expect: "" });
    addScenario(dir, { id: "SC-BAD-002", category: "边界", slug: "empty-object", expectInline: "{}" });
    addScenario(dir, { id: "SC-BAD-003", category: "边界", slug: "silent-false", expect: "  silent: false" });
    addScenario(dir, { id: "SC-BAD-004", category: "边界", slug: "replies-empty", expect: "  replies: []" });
    addScenario(dir, { id: "SC-BAD-005", category: "边界", slug: "silent-string", expect: '  silent: "yes"' });
    addScenario(dir, { id: "SC-BAD-006", category: "边界", slug: "replies-null", expect: "  replies:" });
    const report = runAudit({ cwd: dir, catalog });
    assert.equal(report.ok, false);
    const scenarios = checkByName(report, "scenarios");
    assert.equal(scenarios.ok, false);
    const text = scenarios.violations.join("\n");
    assert.match(text, /SC-BAD-001.*(expect 必须为非空对象|expect must be an object)/);
    assert.match(text, /SC-BAD-002.*(expect 必须为非空对象|expect must contain at least one assertion)/);
    assert.match(text, /SC-BAD-003.*(仅 silent:false|expect must contain at least one assertion)/);
    assert.match(text, /SC-BAD-004.*(replies 必须为非空数组|expect must contain at least one assertion)/);
    assert.match(text, /SC-BAD-005.*(silent 必须为布尔值|expect\.silent must be a boolean)/);
    assert.match(text, /SC-BAD-006.*(replies 必须为非空数组|expect\.replies must be a list)/);
    assert.equal(checkByName(report, "scenario-count").ok, false);
  });
});

test("audit detects duplicate scenario ids and missing ids", () => {
  withTempDir((dir) => {
    const catalog = writeValidWorkspace(dir);
    writeFileSync(
      join(dir, "scenarios", "adapter-qq-official", "dup.scenario.yaml"),
      scenarioText({ id: "SC-FIX-001", expect: REPLIES_EXPECT }),
      "utf8",
    );
    writeFileSync(
      join(dir, "scenarios", "adapter-qq-official", "no-id.scenario.yaml"),
      scenarioText({ id: "", expect: REPLIES_EXPECT }).replace("id: \n", ""),
      "utf8",
    );
    const report = runAudit({ cwd: dir, catalog });
    const text = checkByName(report, "scenarios").violations.join("\n");
    assert.match(text, /SC-FIX-001 重复/);
    assert.match(text, /no-id\.scenario\.yaml:1 缺少场景 id/);
  });
});

test("audit reports malformed scenario YAML with file and line", () => {
  withTempDir((dir) => {
    const catalog = writeValidWorkspace(dir);
    writeFileSync(
      join(dir, "scenarios", "adapter-qq-official", "broken.scenario.yaml"),
      'id: "unterminated\n',
      "utf8",
    );
    const report = runAudit({ cwd: dir, catalog });
    const text = checkByName(report, "scenarios").violations.join("\n");
    assert.match(text, /broken\.scenario\.yaml:\d+/);
  });
});

test("audit detects unregistered scenarios, missing files, id mismatch and invalid categories", () => {
  withTempDir((dir) => {
    const catalog = writeValidWorkspace(dir);
    writeFileSync(
      join(dir, "scenarios", "adapter-qq-official", "unregistered.scenario.yaml"),
      scenarioText({ id: "SC-UNREG-001", expect: REPLIES_EXPECT }),
      "utf8",
    );
    addScenario(dir, { id: "SC-MISMATCH-YAML", category: "边界", slug: "id-mismatch", expect: REPLIES_EXPECT });
    const readmePath = join(dir, "scenarios", "README.md");
    let readme = readFileSync(readmePath, "utf8");
    readme = readme.replace(
      "| `SC-MISMATCH-YAML` | 边界 |",
      "| `SC-MISMATCH-TABLE` | 边界 |",
    );
    readme += "| `SC-MISSING` | 边界 | `scenarios/adapter-qq-official/missing.scenario.yaml` | missing |\n";
    readme += "| `SC-BADCAT` | 未知类别 | `scenarios/adapter-qq-official/id-mismatch.scenario.yaml` | bad category |\n";
    writeFileSync(readmePath, readme, "utf8");
    const report = runAudit({ cwd: dir, catalog });
    const text = checkByName(report, "scenario-classes").violations.join("\n");
    assert.match(text, /unregistered\.scenario\.yaml:1 场景未在/);
    assert.match(text, /登记的 scenario 文件不存在: scenarios\/adapter-qq-official\/missing\.scenario\.yaml/);
    assert.match(text, /场景 id 与 .*不一致/);
    assert.match(text, /类别非法: 未知类别/);
  });
});

test("audit requires a real negative scenario and all five categories per module", () => {
  withTempDir((dir) => {
    const catalog = writeValidWorkspace(dir);
    const readmePath = join(dir, "scenarios", "README.md");
    writeFileSync(
      readmePath,
      readFileSync(readmePath, "utf8").replace("| fixture denied |", "| 占位场景 |"),
      "utf8",
    );
    const placeholderReport = runAudit({ cwd: dir, catalog });
    const placeholderText = checkByName(placeholderReport, "scenario-classes").violations.join("\n");
    assert.match(placeholderText, /模块 adapter-qq-official 缺少真实负向场景/);

    addScenario(dir, {
      id: "SC-OTHER-001",
      category: "正常",
      slug: "only-normal",
      expect: REPLIES_EXPECT,
      moduleDir: "other-module",
      module: "other-module",
    });
    const partialReport = runAudit({ cwd: dir, catalog });
    const partialText = checkByName(partialReport, "scenario-classes").violations.join("\n");
    assert.match(partialText, /模块 other-module 缺少场景类别: 边界、权限拒绝、故障降级、模块交互/);
  });
});

test("audit rejects an empty or missing scenarios directory", () => {
  withTempDir((dir) => {
    const catalog = writeValidWorkspace(dir);
    for (const name of ["normal", "boundary", "denied", "degrade", "interaction"]) {
      rmSync(join(dir, "scenarios", "adapter-qq-official", `${name}.scenario.yaml`), { force: true });
    }
    const emptyReport = runAudit({ cwd: dir, catalog });
    assert.equal(emptyReport.ok, false);
    assert.match(checkByName(emptyReport, "scenario-count").violations.join("\n"), /未找到任何场景文件/);

    const missingReport = runAudit({ cwd: dir, dir: "no-such-scenarios", catalog });
    assert.equal(missingReport.ok, false);
    assert.match(checkByName(missingReport, "scenarios").violations.join("\n"), /no-such-scenarios.*无法读取场景目录/);
  });
});

test("audit commands-catalog detects missing, drifted and malformed docs/commands.json", () => {
  withTempDir((dir) => {
    const catalog = writeValidWorkspace(dir);
    const file = join(dir, "docs", "commands.json");
    const original = readFileSync(file, "utf8");

    writeFileSync(file, `${original} `, "utf8");
    const drifted = runAudit({ cwd: dir, catalog });
    assert.match(checkByName(drifted, "commands-catalog").violations.join("\n"), /与 CLI 命令目录不一致/);

    writeFileSync(file, "{", "utf8");
    const malformed = runAudit({ cwd: dir, catalog });
    assert.match(checkByName(malformed, "commands-catalog").violations.join("\n"), /JSON 解析失败/);

    rmSync(file, { force: true });
    const missing = runAudit({ cwd: dir, catalog });
    assert.match(checkByName(missing, "commands-catalog").violations.join("\n"), /文件不存在/);
  });
});

test("audit commands-catalog validates test references and scenario references", () => {
  withTempDir((dir) => {
    const catalog = [
      {
        command: "no-tests",
        summary: "no tests",
        usage: "roost no-tests",
        options: [],
        tests: [],
      },
      {
        command: "missing-file",
        summary: "missing file",
        usage: "roost missing-file",
        options: [],
        tests: [{ file: "packages/cli/test/nope.test.mjs" }],
      },
      {
        command: "escape",
        summary: "escape",
        usage: "roost escape",
        options: [],
        tests: [{ file: "../outside.test.mjs" }],
      },
      {
        command: "absolute",
        summary: "absolute",
        usage: "roost absolute",
        options: [],
        tests: [{ file: "/etc/passwd" }],
      },
      {
        command: "miss-name",
        summary: "miss name",
        usage: "roost miss-name",
        options: [],
        tests: [{ file: "packages/cli/test/fixture.test.mjs", name: "no such test name" }],
      },
      {
        command: "bad-scenario",
        summary: "bad scenario",
        usage: "roost bad-scenario",
        options: [],
        tests: [{ file: "packages/cli/test/fixture.test.mjs", name: "fixture alpha test" }],
        scenarios: ["SC-NOPE"],
      },
    ];
    writeValidWorkspace(dir, { catalog });
    const report = runAudit({ cwd: dir, catalog });
    const text = checkByName(report, "commands-catalog").violations.join("\n");
    assert.match(text, /命令 no-tests 缺少测试引用/);
    assert.match(text, /命令 missing-file 测试引用文件不存在/);
    assert.match(text, /命令 escape 测试引用路径越界/);
    assert.match(text, /命令 absolute 测试引用路径越界/);
    assert.match(text, /命令 miss-name 测试引用未命中测试名/);
    assert.match(text, /命令 bad-scenario 场景引用不存在: SC-NOPE/);
  });
});

test("runAuditCli writes text and JSON reports with matching exit codes", async () => {
  await withTempDir(async (dir) => {
    const catalog = writeValidWorkspace(dir);
    const passText = await captureIo(() => runAuditCli({ tests: true, cwd: dir, catalog }));
    assert.equal(passText.code, 0);
    assert.match(passText.out, /PASS commands-catalog/);
    assert.match(passText.out, /audit --tests OK/);

    const passJson = await captureIo(() => runAuditCli({ tests: true, cwd: dir, catalog, json: true }));
    assert.equal(passJson.code, 0);
    assert.equal(JSON.parse(passJson.out).ok, true);

    rmSync(join(dir, "docs", "commands.json"), { force: true });
    const failText = await captureIo(() => runAuditCli({ tests: true, cwd: dir, catalog }));
    assert.equal(failText.code, 1);
    assert.match(failText.out, /FAIL commands-catalog/);
    assert.match(failText.out, /audit --tests FAILED \(1\/4\)/);

    const failJson = await captureIo(() => runAuditCli({ tests: true, cwd: dir, catalog, json: true }));
    assert.equal(failJson.code, 1);
    const parsed = JSON.parse(failJson.out);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.checks.length, 4);
    assert.equal(parsed.summary.violations > 0, true);
  });
});

test("audit violations never echo scenario contents or environment values", () => {
  withTempDir((dir) => {
    const catalog = writeValidWorkspace(dir);
    const secret = "TOP-SECRET-ENV-VALUE-023";
    const previous = process.env.ROOST_AUDIT_SECRET;
    process.env.ROOST_AUDIT_SECRET = secret;
    try {
      writeFileSync(
        join(dir, "scenarios", "adapter-qq-official", "secret.scenario.yaml"),
        scenarioText({ id: "SC-SECRET", expect: "  silent: false", when: `when:\n  - event: message\n    type: c2c\n    id: m1\n    content: "${secret}"\n    sender: u1\n    channel: g1` }),
        "utf8",
      );
      const report = runAudit({ cwd: dir, catalog });
      const text = allViolations(report);
      assert.ok(!text.includes(secret));
      assert.match(text, /secret\.scenario\.yaml:\d+ (场景 SC-SECRET|解析失败: scenario SC-SECRET)/);
      assert.ok(!text.includes("content:"));
    } finally {
      if (previous === undefined) delete process.env.ROOST_AUDIT_SECRET;
      else process.env.ROOST_AUDIT_SECRET = previous;
    }
  });
});

function writeCoverageRoot(dir, overrides = {}) {
  const pkg = {
    name: "fixture",
    scripts: {
      "test:coverage":
        overrides.script ??
        'node --import ./packages/kernel/test/ts-loader.mjs --test --experimental-test-coverage --test-coverage-include="packages/*/src/**/*.ts" --test-reporter=lcov --test-reporter-destination=coverage/lcov.info packages/*/test/*.test.mjs',
    },
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2), "utf8");
  const codecov =
    overrides.codecov ??
    [
      "coverage:",
      "  status:",
      "    project:",
      "      default:",
      "        target: 80%",
      "        threshold: 1%",
      "    patch:",
      "      default:",
      "        target: 85%",
      "ignore:",
      '  - "**/test/**"',
      '  - "scripts/**"',
      '  - "docs/**"',
      "",
    ].join("\n");
  if (codecov !== null) writeFileSync(join(dir, "codecov.yml"), codecov, "utf8");
}

function writeLcov(dir, sfLines) {
  mkdirSync(join(dir, "coverage"), { recursive: true });
  const body = sfLines
    .map((sf) => `SF:${sf}\nDA:1,1\nLF:1\nLH:1\nend_of_record\n`)
    .join("");
  writeFileSync(join(dir, "coverage", "lcov.info"), body, "utf8");
}

test("check-coverage-source passes on the repository configuration", () => {
  withTempDir((dir) => {
    for (const name of ["package.json", "codecov.yml"]) {
      writeFileSync(join(dir, name), readFileSync(join(root, name), "utf8"), "utf8");
    }
    const result = runCoverageSource({ root: dir });
    assert.equal(result.name, "coverage-source");
    assert.equal(result.ok, true, result.violations.join("\n"));
  });
});

test("check-coverage-source rejects a test:coverage script without the TS include or with dist", () => {
  withTempDir((dir) => {
    writeCoverageRoot(dir);
    const ok = runCoverageSource({ root: dir });
    assert.equal(ok.ok, true, ok.violations.join("\n"));

    writeCoverageRoot(dir, {
      script:
        'node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=coverage/lcov.info packages/*/test/*.test.mjs',
    });
    const missingInclude = runCoverageSource({ root: dir });
    assert.match(missingInclude.violations.join("\n"), /必须包含 --test-coverage-include/);

    writeCoverageRoot(dir, {
      script:
        'node --test --experimental-test-coverage --test-coverage-include="packages/*/dist/**/*.ts" --test-reporter=lcov packages/*/test/*.test.mjs',
    });
    const distInclude = runCoverageSource({ root: dir });
    assert.match(distInclude.violations.join("\n"), /不得包含 dist/);

    writeCoverageRoot(dir, {
      script:
        'node --test --test-coverage-include="packages/*/src/**/*.ts" --test-reporter=lcov packages/*/test/*.test.mjs',
    });
    const missingCoverageFlag = runCoverageSource({ root: dir });
    assert.match(missingCoverageFlag.violations.join("\n"), /--experimental-test-coverage/);
  });
});

test("check-coverage-source rejects codecov configs that ignore TS sources or lower the patch target", () => {
  withTempDir((dir) => {
    writeCoverageRoot(dir);
    const base = readFileSync(join(dir, "codecov.yml"), "utf8");
    writeFileSync(join(dir, "codecov.yml"), `${base}  - "**/*.ts"\n`, "utf8");
    assert.match(runCoverageSource({ root: dir }).violations.join("\n"), /ignore 不得忽略 TS 源文件/);

    writeFileSync(join(dir, "codecov.yml"), base.replace('  - "docs/**"', '  - "packages/*/src/**"'), "utf8");
    assert.match(runCoverageSource({ root: dir }).violations.join("\n"), /ignore 不得忽略 TS 源文件/);

    writeFileSync(join(dir, "codecov.yml"), base.replace("target: 85%", "target: 70%"), "utf8");
    assert.match(runCoverageSource({ root: dir }).violations.join("\n"), /不得低于 85%|必须不低于 85%/);

    writeFileSync(
      join(dir, "codecov.yml"),
      base.replace('  - "docs/**"', '  - "packages/*/dist/**"'),
      "utf8",
    );
    assert.match(runCoverageSource({ root: dir }).violations.join("\n"), /ignore 不得包含 dist/);

    rmSync(join(dir, "codecov.yml"), { force: true });
    assert.match(runCoverageSource({ root: dir }).violations.join("\n"), /codecov\.yml:1 文件不存在/);
  });
});

test("check-coverage-source validates lcov SF paths and skips when lcov is absent", () => {
  withTempDir((dir) => {
    writeCoverageRoot(dir);
    const absent = runCoverageSource({ root: dir });
    assert.equal(absent.ok, true, absent.violations.join("\n"));

    writeLcov(dir, ["packages/cli/src/cli.ts", "packages/kernel/src/index.ts"]);
    const valid = runCoverageSource({ root: dir });
    assert.equal(valid.ok, true, valid.violations.join("\n"));

    writeLcov(dir, [
      "packages/cli/src/cli.ts",
      "/abs/path/cli.ts",
      "../escape.ts",
      "packages/cli/dist/cli.js",
      "packages/cli/src/../cli.ts",
      "README.md",
    ]);
    const invalid = runCoverageSource({ root: dir });
    assert.equal(invalid.ok, false);
    const text = invalid.violations.join("\n");
    assert.match(text, /coverage\/lcov\.info:6 SF 不得为绝对路径/);
    assert.match(text, /coverage\/lcov\.info:11 SF 不得包含 \.\./);
    assert.match(text, /coverage\/lcov\.info:16 SF 不得包含 dist\//);
    assert.match(text, /coverage\/lcov\.info:21 SF 不得包含 \.\./);
    assert.match(text, /coverage\/lcov\.info:26 SF 必须匹配 packages\/<pkg>\/src\/\*\*\/\*\.ts/);

    writeFileSync(join(dir, "coverage", "lcov.info"), "TN:\n", "utf8");
    assert.match(runCoverageSource({ root: dir }).violations.join("\n"), /未找到 SF: 记录/);
    assert.equal(existsSync(join(dir, "coverage", "lcov.info")), true);
  });
});
