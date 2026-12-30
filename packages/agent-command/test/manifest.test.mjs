// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateManifest } from "@roost/sdk";
import * as pkg from "../src/index.ts";
import { resolveConfig } from "../src/index.ts";

const manifestUrl = new URL("../manifest.json", import.meta.url);
const packageUrl = new URL("../package.json", import.meta.url);

test("manifest passes validateManifest and declares agent metadata", () => {
  const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));
  const result = validateManifest(manifest);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(manifest.name, "agent-command");
  assert.equal(manifest.kind, "agent");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.license, "MPL-2.0");
  assert.equal(manifest.api, 1);
  assert.equal(manifest.engines.kernel, "^0.1.0");
  assert.deepEqual(manifest.platforms, ["node", "dsh", "android", "ios"]);
  assert.deepEqual(manifest.permissions, ["storage", "net"]);
  assert.equal(manifest.isolation, "in-process");
  assert.deepEqual(manifest.provides, ["agent@1"]);
  assert.deepEqual(manifest.maintainers, ["tdcq9594"]);
  assert.equal(manifest.budget.maxSrcLines, 2000);
});

test("package metadata uses workspace dependencies only", () => {
  const pkgJson = JSON.parse(readFileSync(packageUrl, "utf8"));
  assert.equal(pkgJson.name, "@roost/agent-command");
  assert.equal(pkgJson.version, "0.1.0");
  assert.equal(pkgJson.license, "MPL-2.0");
  assert.equal(pkgJson.type, "module");
  assert.equal(pkgJson.main, "./dist/index.js");
  for (const [name, version] of Object.entries(pkgJson.dependencies ?? {})) {
    assert.equal(version, "workspace:*", `${name} must be workspace:*`);
  }
  for (const [name, version] of Object.entries(pkgJson.devDependencies ?? {})) {
    assert.equal(version, "workspace:*", `${name} must be workspace:*`);
  }
});

test("public API exports expected pure functions and module with no default export", () => {
  assert.equal(pkg.default, undefined);
  assert.equal(pkg.agentCommandModule.name, "agent-command");
  assert.deepEqual(pkg.agentCommandModule.inject, ["session@1", "ai.chat@1"]);
  for (const name of [
    "decideTrigger",
    "extractMessageText",
    "toPlainText",
    "splitReply",
    "truncateReply",
    "redactSecrets",
    "checkAccess",
    "isOwner",
    "isAdmin",
    "isPrivileged",
    "matchesIdentity",
    "resolveMessageScope",
    "buildChatMessages",
    "parseCommand",
    "executeCommand",
    "buildHelpText",
    "createMetrics",
    "resolveConfig",
    "createGroupSwitchStore",
  ]) {
    assert.equal(typeof pkg[name], "function", `${name} should be exported`);
  }
  assert.ok(Array.isArray(pkg.KNOWN_COMMANDS));
});

test("resolveConfig applies defaults and rejects invalid configuration", () => {
  const defaults = resolveConfig();
  assert.equal(defaults.aiService, "ai.chat@1");
  assert.equal(defaults.sessionService, "session@1");
  assert.equal(defaults.maxMessages, 40);
  assert.equal(defaults.maxChars, 8000);
  assert.equal(defaults.stream, false);
  assert.equal(defaults.output.format, "plain");
  assert.equal(defaults.output.quote, false);
  assert.equal(defaults.output.minIntervalMs, 0);
  assert.equal(defaults.output.maxReplyChars, 10000);
  assert.equal(defaults.trigger.groupPassthrough, "mention");
  assert.deepEqual(defaults.trigger.prefixes, ["!"]);
  assert.deepEqual(defaults.trigger.mentionPlatforms, ["qq-official"]);
  assert.equal(defaults.groupDefaultEnabled, true);
  assert.equal(defaults.allowSelfReset, true);
  assert.equal(defaults.namespace, "agent-command");

  assert.throws(() => resolveConfig({ maxMessages: -1 }), /maxMessages/);
  assert.throws(() => resolveConfig({ trigger: { groupPassthrough: "sometimes" } }), /groupPassthrough/);
  assert.throws(() => resolveConfig({ output: { format: "html" } }), /format/);
  assert.throws(() => resolveConfig({ output: { minIntervalMs: -5 } }), /minIntervalMs/);
  assert.throws(() => resolveConfig({ secrets: "not-array" }), /secrets/);
  assert.throws(() => resolveConfig({ scopePolicy: "bad" }), /scopePolicy/);
});
