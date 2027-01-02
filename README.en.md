# Roost

[![ci](https://github.com/roost-qq/roost/actions/workflows/ci.yml/badge.svg)](https://github.com/roost-qq/roost/actions/workflows/ci.yml) [![CodeScene Average Code Health](https://codescene.io/projects/89866/status-badges/average-code-health)](https://codescene.io/projects/89866) [![CodeScene Hotspot Code Health](https://codescene.io/projects/89866/status-badges/hotspot-code-health)](https://codescene.io/projects/89866) [![codecov](https://codecov.io/gh/roost-qq/roost/branch/main/graph/badge.svg)](https://codecov.io/gh/roost-qq/roost)

[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-brightgreen.svg)](LICENSE) [![Node](https://img.shields.io/badge/node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org) [![pnpm](https://img.shields.io/badge/pnpm-12.15.0-F69220?logo=pnpm&logoColor=white)](https://pnpm.io) [![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md) [![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](CODE_OF_CONDUCT.md)

Roost is a modular, multi-platform, multimodal **agent runtime**: one headless kernel (`@roost/kernel`) plus removable modules for chat, voice, vision, sensors, tools and device/automation outputs. CLI, WebUI, desktop app, DSH plugin, mobile apps and server are all combinations of the same kernel with different modules.

> 中文：见 [README.md](README.md)。

## Status

**0.1 basic conversation loop (in progress)**: the end-to-end path "message intake → trigger → session context → model call → output (chunking/fallback/pacing)" runs on the same kernel, including CLI (`run`/`chat`/`serve`/`sandbox`), WebUI chat and sandbox, the official QQ adapter, OpenAI-compatible provider, SQLite KV/session storage, session scopes, the local adapter, a zero-install `lite-cli` artifact, scenario tests and quality gates. 0.1 is still being finished (real-model/live validation, face semantics and multimodal input/output abstraction) and is not yet a stable release.

The direction goes beyond chat: platform-neutral input/output contracts (multimodal inputs: voice/image/files/sensors/events; structured outputs: text/speech/image/actions/devices/webhooks) with capability negotiation will bring more scenarios in; desktop/mobile/marketplace/MCP are covered by the product plan.

## Layout

| Path | Purpose |
|---|---|
| `packages/kernel` | Kernel: reversible effects, service injection, fiber lifecycle and failure rollback |
| `packages/sdk` | Public contracts: manifest, message/session/host/provider interfaces and JSON Schemas |
| `packages/depot` | Dependency resolution: semver constraints, content hashing and dependency graph cleanup |
| `packages/host-node` | Host API for the Node shell (FS, SQLite, hashing, time, etc.) |
| `packages/host-dsh` / `packages/host-android` | DSH and Android host shells / minimal validation shells |
| `packages/runtime` | Shared runtime assembly: config validation/redaction, host+storage+session+provider+agent+adapters, failure cleanup |
| `packages/adapter-qq-official` | Official QQ bot platform adapter (gateway, messaging, face semantics, passive replies) |
| `packages/adapter-local` | In-process local platform adapter (shared by CLI chat/WebUI/sandbox) |
| `packages/ai-provider-openai-compatible` | OpenAI-compatible `/chat/completions` provider (streaming, retries, redaction) |
| `packages/agent-core` | Shared agent text utilities (Markdown downgrade, chunking, truncation, redaction, error summaries) |
| `packages/agent-command` | Conversation agent module (trigger routing, session context, model calls, output, admin commands) |
| `packages/storage-sqlite` / `packages/session-builtin` | SQLite KV storage and per-scope session history/window/reset |
| `packages/cli` | `roost` CLI entrypoint (dispatches to `ui-cli` and other modules) |
| `packages/ui-cli` | CLI command catalog/audit and `run`/`chat`/`serve`/`sandbox` command implementations |
| `packages/ui-web` | Zero-dependency WebUI (chat/sandbox pages + HTTP API/SSE server) |
| `packages/test-kit` / `packages/scenario-core` | Test fixtures (sandbox adapter/fake model/fault injection) and scenario YAML parser/runner |
| `packages/pack` | Feature pack manifest validation and CLI helpers |
| `docs/` / `scenarios/` / `rules/` | Docs, scenario tests and rule library |

## Quick start

Requires Node ≥ 24 (LTS) and pnpm.

```bash
pnpm install
pnpm build
pnpm test
pnpm check:gates
pnpm check:gen
node packages/cli/dist/cli.js doctor --json
```

Zero-install artifact (only Node required to run `dist/lite-cli`):

```bash
pnpm build:lite
node dist/lite-cli/roost.mjs --help
```

Use `pnpm build:lite -- --out <dir>` to target a new or empty directory; non-empty external directories are refused by default. Pass `--force` only when you explicitly confirm replacing their contents.

Common commands (`--json` for machine-readable output):

```bash
node packages/cli/dist/cli.js sandbox --headless --json    # offline sandbox (fake model, no network)
ROOST_AI_BASE_URL=<url> ROOST_AI_API_KEY=<key> ROOST_AI_MODEL=<model> \
  node packages/cli/dist/cli.js chat --json                 # local CLI chat (same kernel)
ROOST_AI_BASE_URL=<url> ROOST_AI_API_KEY=<key> ROOST_AI_MODEL=<model> \
  node packages/cli/dist/cli.js serve --port 8787 --json    # local WebUI (127.0.0.1 only)
ROOST_QQ_APP_ID=<appId> ROOST_QQ_CLIENT_SECRET=<secret> \
ROOST_AI_BASE_URL=<url> ROOST_AI_API_KEY=<key> ROOST_AI_MODEL=<model> \
  node packages/cli/dist/cli.js run --json                  # full QQ chat bot
```

> Model credentials come from `ROOST_AI_*` and QQ credentials from `ROOST_QQ_*` environment variables and are never committed; see `packages/runtime/README.md` and each package README. `run`/`chat`/`serve`/`sandbox` share the same runtime assembly; `echo` remains a minimal echo diagnostic command.

## Docs and roadmap

- Product plan: [docs/plan/product-plan-v1.6.md](docs/plan/product-plan-v1.6.md) · [English summary](docs/plan/product-plan-v1.6.en.md)
- Glossary: [docs/GLOSSARY.md](docs/GLOSSARY.md) · [English](docs/GLOSSARY.en.md)
- ADRs: [docs/adr/](docs/adr/) · Real-device/platform constraint registry: [docs/constraints/](docs/constraints/) · Quality/boundary conventions: [docs/conventions/](docs/conventions/) ([runtime & lifecycle](docs/conventions/runtime-lifecycle.md), [errors & observability](docs/conventions/observability-errors.md), [boundaries & security](docs/conventions/boundaries.md)) · Rule library: [rules/](rules/)
- AI entry points: [AGENTS.md](AGENTS.md) · [llms.txt](llms.txt)

## Quality gates

CI runs, in order: `install --frozen-lockfile`, `build`, `test:scenario`, `typecheck`, `check:gen`, `check:gates` and `test:coverage` (Codecov uploads do not block); the required branch-protection checks are `test`, `CodeScene Code Health Review (main)` and `codecov/patch` (strict: branches must be up to date with main). The `docs` gate in `check:gates` verifies, in addition to bilingual pairing and front-matter, relative links and heading anchors, banned process traces, product-plan version and glossary consistency, ADR number uniqueness, real-device/platform constraint registry ids and pairing, both CodeScene average/hotspot dynamic badges and ci/codecov badges; the `module-size` gate enforces frozen per-package budgets from `scripts/budget-baseline.json` (manifest `budget` may only tighten; a missing or invalid baseline file fails). The CodeScene average/hotspot badges and the codecov badge are quality-tracking signals; required checks are authoritative.

## License

Code is MPL-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE); the documentation license follows open item T-07 (not yet decided).
