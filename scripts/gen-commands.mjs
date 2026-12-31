#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const catalogFile = join(root, "packages", "ui-cli", "dist", "catalog.js");
const outFile = join(root, "docs", "commands.json");

async function loadCatalog() {
  if (!existsSync(catalogFile)) {
    console.error("gen:commands failed: packages/ui-cli/dist/catalog.js 不存在，请先运行 `pnpm build`");
    process.exit(1);
  }
  const mod = await import(pathToFileURL(catalogFile).href);
  if (typeof mod.renderCommandsJson !== "function") {
    console.error("gen:commands failed: packages/ui-cli/dist/catalog.js 未导出 renderCommandsJson");
    process.exit(1);
  }
  return mod.renderCommandsJson();
}

const content = await loadCatalog();
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(outFile, "utf8");
  } catch {
    /* missing file counts as mismatch */
  }
  if (current !== content) {
    console.error("check:gen failed: docs/commands.json is out of date; run `pnpm gen:commands`");
    process.exit(1);
  }
  console.log("docs/commands.json is up to date");
} else {
  writeFileSync(outFile, content, "utf8");
  console.log("wrote docs/commands.json");
}
