---
id: CONV-NAMING-EN
title: Roost Naming Conventions
lang: en
type: policy
status: active
updated: 2026-12-30
tags: [convention, naming, api, modules]
summary: Unified naming rules for Roost package names, module names, service contracts, events, HTTP APIs, CLI, environment variables, config keys, code and documentation.
related: [CONV-NAMING]
translationOf: CONV-NAMING
---

# Roost Naming Conventions

Applies to all `roost-*` repositories, modules, interfaces, commands and documents. Principles: English identifiers, unambiguous meaning, one shape per category, machine-checkable; no pinyin and no meaningless abbreviations.

## 1. Packages and modules

| Kind | Package name | Directory | Manifest `name` | Examples |
|---|---|---|---|---|
| Core infrastructure | `@roost/<name>` | `packages/<name>` | n/a | `@roost/kernel`, `@roost/sdk`, `@roost/depot`, `@roost/cli` |
| Shell `shell` | `@roost/host-<target>` | `packages/host-<target>` | `host-<target>` | `host-node`, `host-desktop`, `host-dsh`, `host-android`, `host-ios` |
| Adapter `adapter` | `@roost/adapter-<platform>` | `packages/adapter-<platform>` | `adapter-<platform>` | `adapter-qq-official`, `adapter-onebot`, `adapter-telegram`, `adapter-satori` |
| AI provider `ai-provider` | `@roost/ai-provider-<name>` | `packages/ai-provider-<name>` | `ai-provider-<name>` | `ai-provider-openai-compatible`, `ai-provider-anthropic`, `ai-provider-ollama`, `ai-provider-router` |
| Agent `agent` | `@roost/agent-<name>` | `packages/agent-<name>` | `agent-<name>` | `agent-command`, `agent-companion`, `agent-dsh` (`agent-core` is a shared library) |
| Feature `feature` | `@roost/feature-<name>` | `packages/feature-<name>` | `feature-<name>` | `feature-persona`, `feature-memory`, `feature-mood`, `feature-market` |
| Storage `storage` | `@roost/storage-<name>` | `packages/storage-<name>` | `storage-<name>` | `storage-sqlite`, `storage-vector` |
| UI `ui` | `@roost/ui-<name>` | `packages/ui-<name>` | `ui-<name>` | `ui-cli`, `ui-web`, `ui-desktop`, `ui-mobile`, `ui-dsh` |
| Panel `panel` | `@roost/panel-<name>` | `packages/panel-<name>` | `panel-<name>` | `panel-overview` |
| Tool `tool` | `@roost/tool-<name>` | `packages/tool-<name>` | `tool-<name>` | `tool-browser`, `tool-mcp-server` |

- Lowercase kebab-case only; platform and implementation names use official lowercase forms (`qq-official`, `openai-compatible`, `deepseek`).
- Short names in the plan (`persona`, `memory`) are concepts; actual module names are `feature-persona`, `feature-memory`. Legacy base feature packages (e.g. `session-builtin`) keep their existing names and are not retro-renamed; new feature modules always use `feature-<name>`.
- Third-party modules may use `@<scope>/roost-<kind>-<name>`; `manifest.name` remains `<kind>-<name>` or `<scope>-<kind>-<name>` per marketplace review.

## 2. Service contracts and events

- Contract services: `<domain>[.<sub>]@<major>`, lowercase dot-separated; major increments on breaking change. Examples: `memory@1`, `ai.chat@1`, `storage.kv@1`, `adapter@1`, `session@1`, `ui@1`, `tts@1`, `asr@1`.
- Implementation / platform services: `<domain>.<name>@<major>`, e.g. `adapter.qq-official@1`; capability service `adapter.qq-official.capabilities@1`.
- Events: `<domain>.<past-tense-verb>`, lowercase dot-separated. Examples: `message.received`, `message.sent`, `session.rebuilt`, `module.loaded`, `config.changed`.
- Colon-form service names (`adapter:qq-official`) are forbidden; exception: `platform:<name>` entries in module `provides` (e.g. `platform:qq-official`, `platform:local`) are platform declarations, not service contracts, and are not covered by this rule.

## 3. HTTP API and JSON

- Paths: `/api/v1/<resource>` with plural kebab-case resources; sub-resources as path segments (`/api/v1/modules/<name>/config`); camelCase query parameters.
- Event stream: `/api/v1/events` (WebSocket / SSE), event names identical to kernel events.
- JSON fields: camelCase; booleans prefixed `is` / `has` / `can`; timestamps in epoch milliseconds (`timestamp`, `createdAt`); durations carry unit suffixes (`timeoutMs`, `ttlSeconds`).
- Error body: `{ "ok": false, "error": { "code": "ROOST-E-<DOMAIN>-<NNN>", "message": "...", "hint": "...", "docsUrl": "..." } }`; domains uppercase (`CLI`, `ADAPTER-QQ`, `DEPOT`, `KERNEL`, `MCP`, `MARKET`).
- Success body: `{ "ok": true, ... }` (same shape for CLI `--json` and HTTP).

## 4. CLI and configuration

- Binary `roost`; subcommands `roost <group> <verb> [args]` with singular-noun groups (`module`, `deps`, `market`, `sandbox`, `mcp`, `data`, `service`, `feed`) and verb or verb-phrase commands (`list`, `add`, `remove`, `install`, `search`, `verify`, `replay`, `autoremove`, `cleanup`).
- Exception: `roost test:scenario` is a pnpm script alias (`pnpm test:scenario` compound command) — the colon form exists only in npm/pnpm script names and is outside the CLI subcommand verb rule.
- Flags `--kebab-case`; `--json` available globally.
- Environment variables `ROOST_<UPPER_SNAKE>` (`ROOST_DATA_DIR`, `ROOST_LANG`, `ROOST_QQ_APP_ID`, `ROOST_QQ_CLIENT_SECRET`).
- Config and manifest keys: camelCase (`appId`, `clientSecret`, `wsUrl`, `apiBase`, `tokenEndpoint`, `licenseClass`, `sourceUrl`, `aiHints`).
- Storage keys / table prefixes: `<module>_<name>` lowercase snake_case derived from the module name.

## 5. TypeScript code

- Files and directories: kebab-case.
- Types / interfaces / classes / enums: PascalCase without `I` prefix; options types end with `Options`, configs with `Config`.
- Functions, variables, parameters: camelCase; booleans prefixed `is` / `has` / `can`; async functions use verbs.
- Constants: module-level immutable constants in `UPPER_SNAKE`; exported constant maps may use PascalCase (`CONTRACTS`).
- Named exports only, no default exports.
- SPDX header: `// SPDX-License-Identifier: MPL-2.0` (second line for shebang files).

## 6. Tests, docs and versions

- Tests: `packages/<pkg>/test/<topic>.test.mjs`; sentence-style English test names; scenario ids `SC-<MODULE>-<NNN>`, files `scenarios/<module>/<slug>.scenario.yaml` (actual file names carry the `.scenario` infix).
- Doc ids: `ADR-NNNN`, `ARCH-NNN`, `POLICY-NNN`, `CONV-<NAME>`, `GLOSSARY`, `ROOST-PLAN-001`, `CONSTRAINT-<NAME>` (real-device/platform constraint registry); rule ids `R-<NNN>`.
- Branches `feat|fix|chore|docs|refactor/<kebab>`; Conventional Commits in English with package basename scope; tags `vX.Y.Z`; semantic product versions.
- Assets: `<module>/<kind>/<name>`.

## 7. Forbidden

Pinyin names, non-ASCII directory names, underscore package names, mixed singular/plural resources, duplicated `roost-` prefix, colon-form service names, default exports, unit-less time or size fields.
