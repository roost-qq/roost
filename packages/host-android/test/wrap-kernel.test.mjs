// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { wrapKernelSource } from "../scripts/prepare-kernel.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(packageRoot, "..", "..");
const kernelDist = join(repoRoot, "packages", "kernel", "dist", "index.js");
const assetFile = join(packageRoot, "android", "app", "src", "main", "assets", "roost", "kernel.bundle.js");

function loadWrappedKernel(code) {
  const context = vm.createContext({});
  vm.runInContext(code, context, { filename: "kernel.bundle.js" });
  return vm.runInContext("globalThis.RoostKernel", context);
}

test("wrapKernelSource turns export declarations and lists into a classic script", () => {
  const sample = [
    "export class Counter {",
    "  constructor() { this.value = 0; }",
    "  inc() { return ++this.value; }",
    "}",
    "export function makeCounter() { return new Counter(); }",
    "export const label = \"demo\";",
    "const internal = 1;",
    "export { internal as hidden, label as renamedLabel };",
  ].join("\n");
  const { code, exports } = wrapKernelSource(sample);
  assert.equal(/\bexport\b/.test(code), false);
  assert.deepEqual(exports, ["Counter", "makeCounter", "label", "hidden", "renamedLabel"]);
  const kernel = loadWrappedKernel(code);
  assert.equal(kernel.label, "demo");
  assert.equal(kernel.hidden, 1);
  assert.equal(kernel.renamedLabel, "demo");
  assert.equal(kernel.makeCounter().inc(), 1);
});

test("wrapKernelSource rejects module syntax and unsupported exports", () => {
  assert.throws(() => wrapKernelSource(""), /empty kernel source/);
  assert.throws(() => wrapKernelSource("export default 1;"), /unsupported export syntax/);
  assert.throws(() => wrapKernelSource("export * from \"./x.js\";"), /unsupported export syntax/);
  assert.throws(() => wrapKernelSource("import fs from \"node:fs\";\nexport const x = 1;"), /static import/);
  assert.throws(() => wrapKernelSource("const fs = require(\"node:fs\");\nexport const x = 1;"), /require\(\)/);
  assert.throws(() => wrapKernelSource("const x = 1;"), /no exports/);
});

test("wrapped kernel dist runs in a classic script context", { skip: !existsSync(kernelDist) }, async () => {
  const { code, exports } = wrapKernelSource(readFileSync(kernelDist, "utf8"));
  assert.ok(exports.includes("Kernel"));
  assert.ok(exports.includes("createContext"));
  const kernel = loadWrappedKernel(code);
  const ctx = kernel.createContext();
  const events = [];
  ctx.effect(() => {
    events.push("setup");
    return () => events.push("cleanup");
  });
  const fiber = ctx.plugin({
    name: "probe",
    inject: ["greeting"],
    apply(c) {
      c.on("ping", (value) => events.push(`ping:${value}`));
      return () => events.push("disposed");
    },
  });
  assert.equal(fiber.state, "PENDING");
  ctx.provide("greeting", "hi");
  assert.equal(fiber.state, "ACTIVE");
  ctx.emit("ping", 7);
  await ctx.dispose();
  assert.equal(ctx.fibers.length, 0);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.has("greeting"), false);
  assert.deepEqual(events, ["setup", "ping:7", "disposed", "cleanup"]);
});

test("android asset matches the wrapped kernel dist", { skip: !existsSync(assetFile) || !existsSync(kernelDist) }, () => {
  const expected = wrapKernelSource(readFileSync(kernelDist, "utf8")).code;
  const actual = readFileSync(assetFile, "utf8");
  assert.equal(actual, expected);
});
