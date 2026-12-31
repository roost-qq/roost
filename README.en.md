# Roost

[![ci](https://github.com/roost-qq/roost/actions/workflows/ci.yml/badge.svg)](https://github.com/roost-qq/roost/actions/workflows/ci.yml) [![CodeScene Average Code Health](https://codescene.io/projects/89866/status-badges/average-code-health)](https://codescene.io/projects/89866) [![codecov](https://codecov.io/gh/roost-qq/roost/branch/main/graph/badge.svg)](https://codecov.io/gh/roost-qq/roost)

[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-brightgreen.svg)](LICENSE) [![Node](https://img.shields.io/badge/node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org) [![pnpm](https://img.shields.io/badge/pnpm-12.15.0-F69220?logo=pnpm&logoColor=white)](https://pnpm.io) [![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md) [![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](CODE_OF_CONDUCT.md)

A modular, cross-platform bot runtime: one headless kernel (`@roost/kernel`) plus removable modules. CLI, WebUI, desktop app, DSH plugin and mobile apps are all combinations of the same kernel with different modules.

> 中文：见 [README.md](README.md)。

## Status

Phase 0 foundation (v0.1 in progress): kernel, SDK contracts, Depot resolution helpers, the `host-node` host and the `roost` CLI are in place; feature modules (adapters, model providers, conversation runtimes, marketplace, MCP, etc.) follow the roadmap.

## Layout

| Path | Purpose |
|---|---|
| `packages/kernel` | Kernel: reversible effects, service injection, fiber lifecycle |
| `packages/sdk` | Public contracts: manifest types, message model, service interfaces, JSON Schema |
| `packages/depot` | Dependency resolution: semver constraints, content hashing, content-addressed store layout |
| `packages/host-node` | Host API implementation for the Node shell (only package importing `node:fs` etc.) |
| `packages/cli` | `roost` CLI (`version`, `doctor`, `module list`) |
| `docs/` | Glossary, ADRs, code map, machine-readable index |
| `scenarios/` | Scenario test catalogue (skeleton) |
| `rules/` | Rule library (skeleton, rules as code) |

## Quick start

Requires Node ≥ 24 (LTS) and pnpm.

```bash
pnpm install
pnpm build
pnpm test
pnpm check:gen
node packages/cli/dist/cli.js doctor --json
ROOST_QQ_APP_ID=<appId> ROOST_QQ_CLIENT_SECRET=<secret> node packages/cli/dist/cli.js echo
```

## License

MPL-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
