// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createContext } from "@roost/kernel";
import { validateManifest } from "@roost/sdk";
import * as uiCli from "../src/index.ts";

test("ui-cli manifest is a valid kind=ui manifest with empty provides and bounded budget", () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const result = validateManifest(manifest);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(manifest.name, "ui-cli");
  assert.equal(manifest.kind, "ui");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.license, "MPL-2.0");
  assert.equal(manifest.api, 1);
  assert.deepEqual(manifest.provides, []);
  assert.deepEqual(manifest.permissions, []);
  assert.ok(manifest.budget.maxSrcLines <= 2000);
  assert.ok(manifest.budget.maxFiles <= 12);
  assert.ok(manifest.budget.maxExports <= 30);
});

test("uiCliModule loads and unloads without side effects and package exposes expected APIs", async () => {
  const ctx = createContext();
  const fiber = ctx.plugin(uiCli.uiCliModule);
  await fiber.ready;
  assert.equal(fiber.name, "ui-cli");
  assert.equal(fiber.state, "ACTIVE");
  assert.deepEqual(ctx.fibers.map((f) => f.name), ["ui-cli"]);
  await ctx.dispose();
  assert.equal(ctx.fibers.length, 0);
  assert.equal(typeof uiCli.runAudit, "function");
  assert.equal(typeof uiCli.runAuditCli, "function");
  assert.equal(typeof uiCli.runChatCommand, "function");
  assert.equal(typeof uiCli.runRunCommand, "function");
  assert.equal(typeof uiCli.runAgentCli, "function");
  assert.equal(typeof uiCli.renderCommandsJson, "function");
  assert.equal(typeof uiCli.renderHelpLines, "function");
  assert.ok(Array.isArray(uiCli.CLI_COMMANDS));
  assert.ok(uiCli.SCENARIO_IDS.length === 13);
  assert.equal(uiCli.default, undefined);
});

test("new package metadata uses workspace deps only and paired READMEs exist", () => {
  const packages = [
    ["ui-cli", "@roost/ui-cli"],
    ["runtime", "@roost/runtime"],
    ["adapter-local", "@roost/adapter-local"],
  ];
  for (const [dir, name] of packages) {
    const url = (rel) => new URL(`../../${dir}/${rel}`, import.meta.url);
    const pkg = JSON.parse(readFileSync(url("package.json"), "utf8"));
    assert.equal(pkg.name, name);
    assert.equal(pkg.license, "MPL-2.0");
    assert.equal(pkg.type, "module");
    for (const version of Object.values(pkg.dependencies ?? {})) assert.equal(version, "workspace:*");
    assert.equal(existsSync(url("README.md")), true, `${dir} README.md`);
    assert.equal(existsSync(url("README.en.md")), true, `${dir} README.en.md`);
  }
});

test("ui-cli catalog exposes run and chat commands with matching help lines", () => {
  for (const name of ["run", "chat"]) {
    const entry = uiCli.CLI_COMMANDS.find((item) => item.command === name);
    assert.ok(entry, `catalog has ${name}`);
    assert.ok(entry.options.includes("--json"));
    assert.ok(entry.tests.length >= 2);
  }
  const help = uiCli.renderHelpLines().join("\n");
  assert.match(help, /run\s+Run the full QQ conversation bot/);
  assert.match(help, /chat\s+Interactive local terminal conversation/);
});
