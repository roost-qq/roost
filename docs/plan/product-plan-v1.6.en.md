---
id: ROOST-PLAN-001-EN
title: Roost Product Plan (English Summary)
lang: en
type: plan-summary
status: active
updated: 2026-12-31
tags: [roost, plan, architecture, governance]
summary: English summary of the Roost product plan (v1.6; positions Roost as a modular, multi-platform, multimodal agent runtime and adds input/output extensibility and evolution-headroom principles); the Chinese main text prevails on differences.
related: [ROOST-PLAN-001]
translationOf: ROOST-PLAN-001
---

# Roost Product Plan (English Summary)

> This English edition is a summary and key-table companion to the Chinese main text ([product-plan-v1.6.md](./product-plan-v1.6.md), ROOST-PLAN-001, v1.6). Where the two differ, the Chinese main text prevails.

| Document | Value |
|---|---|
| Document ID | ROOST-PLAN-001-EN |
| Version | v1.6 (repositions Roost as a modular, multi-platform, multimodal agent runtime; adds input/output extensibility and evolution-headroom principles; summary) |
| Release date | 2026-12-31 |
| Scope | Roost kernel, module system, marketplace and distributions |
| Companion | Chinese edition: [product-plan-v1.6.md](./product-plan-v1.6.md) |
| Maintained by | Roost core maintainers |

## 1. Overview

### 1.1 Positioning

Roost is a modular, multi-platform, multimodal **agent runtime** product line. Its core is a headless runtime kernel (`@roost/kernel`, hosted in the single repository `roost-qq/roost`) that neither depends on a UI nor binds to a shell. Every capability — shells, UIs, platform adapters, AI providers, agent runtimes, input/output codecs and capability negotiation, features and storage — is delivered as a removable module. It is not limited to chat bots: the input side keeps a platform-neutral extension surface for voice, image, files, sensors and events, while the output side keeps structured output intents and capability negotiation for text, speech, image, actions, devices and webhooks; 0.1 validates the kernel path vertically through the chat loop, and later directions plug in through the extension surfaces. Every distribution (CLI edition, WebUI edition, Windows / macOS / Linux desktop apps, DSH plugin, mobile apps, server container) is the result of combining the same kernel with a set of modules, declared as a Flavor manifest rather than maintained as a separate code line.

Product name: **Roost**. Repositories use the `roost-*` prefix.

### 1.2 Design Goals (ten hard requirements)

| Requirement | Mechanism | Acceptance |
|---|---|---|
| Highly customizable | Everything is a module; multiple implementations per capability; `provides` / `requires` injection; configuration as composition; adapter capability negotiation | One kernel runs as CLI, WebUI, desktop, DSH plugin and mobile; swapping AI provider, adapter, UI, memory or TTS needs no code change |
| Maintainable | Reversible effects (`ctx.effect`, LIFO rollback); dependency-driven lifecycle; 800-line file limit; schema-driven config; TypeScript run directly; layered dependencies | File-size gate; zero residue after hot reload; new dependencies require an ADR |
| Open ecosystem | Open SDK, scaffold and test kit; per-module licensing including proprietary modules; three isolation tiers; fine-grained permissions and install-time consent; signed marketplace | An external developer can publish a module from docs alone; unsigned modules load in developer mode; permission revocation is immediate |
| Strong compatibility | Unified message model and capability negotiation; three contract version layers (`engines.kernel` compatibility range, `service@major`, capabilities); compatibility matrix; two-minor deprecation notice; data schema migration | One feature module degrades correctly across QQ, Telegram and Satori adapters; legacy data imports cleanly |
| Optimized | Performance budgets in CI benchmarks; lazy module loading; streaming passthrough; connection reuse; SQLite WAL; caching and backpressure; heavy work offloaded to worker/process | Budget table (§2.10) is benchmarked; regressions block |
| AI-friendly | Root and per-package `AGENTS.md`; `llms.txt`; JSON Schemas; types as docs; unified error codes with hints; `--json` introspection; fixed module layout; contract tests in scaffold | An AI unfamiliar with the repository can add an adapter, change a feature and fix a test using only the docs |
| Bilingual (zh/en) | Paired docs (`foo.md` + `foo.en.md`); site `/zh` and `/en`; glossary as single source of translation; `ctx.i18n` and module locale files; bilingual UI, CLI, errors and marketplace cards | Docs pairing and i18n-key gates pass; no residual text after switching language |
| Contributor-friendly | Bilingual CONTRIBUTING and four tutorials; `roost dev` sandbox with `adapter-sandbox`; `roost new` / `roost test` / `roost publish`; staged CI feedback; 48h first response (general PRs; security reports follow §6.3: 24h confirmation, 72h initial assessment) | New developer runs `roost dev` within 30 minutes of following CONTRIBUTING |
| Automated | Single sources of truth (source, manifests, changesets, glossary); Actions and scripts generate docs, schemas, market index, checksums, changelogs, installers and site; `check:gen` re-runs generators with no diff | No manual sync changes in PRs; one merge completes the release pipeline |
| Extensible / headroom | Versioned contracts; unknown manifest fields and `x-*` slots preserved; extensible enums; isolation tiers upgradeable in place; extensible message segments; platform-neutral input/output extension surface (multimodal Input Envelope, Output Intent/Output Sink and capability negotiation); multi-source feeds; migration framework; feature flags; staged rollout; plugin points; visible, adjustable prompts and configuration | Adding a tier, channel, quality level, platform, input modality or output sink requires no change to existing module manifests or core; unsupported inputs/outputs degrade or reject explicitly |

### 1.3 Scope

- **Phase 0.x**: Windows / macOS / Linux, CLI edition, WebUI edition, DSH plugin form, core module migration, marketplace and Depot, bilingual documentation; input/output extension contracts (reserved for multimodal inputs and multiple output sinks).
- **Later**: Android standalone, iOS companion, custom bundle build service, WASM isolation tier, cloud sync, commercial modules; voice, vision, sensors, devices and automation outputs plug in through the extension surface.

### 1.4 Glossary

| 中文 | English | Note |
|---|---|---|
| 内核 | kernel | `@roost/kernel`, headless runtime |
| 外壳 | shell | Process entry and host API implementation (`host-node`, `host-desktop`, …) |
| 模块 | module | Removable unit declared by a manifest |
| 适配器 | adapter | Platform I/O module (`adapter-qq-official`) |
| 机器人 | bot | Platform-side account/bot instance (e.g. a QQ bot), not the project positioning itself |
| 多模态 | multimodal | Support for text/voice/image/file/sensor/event inputs and outputs |
| 模态 | modality | Content form of input/output (text/audio/image/file/sensor/event, etc.) |
| 输入信封 | Input Envelope | Platform-neutral normalized input event (source, modality, content, attachments, trust level); reserved contract of the planned input/output abstraction |
| 输出意图 / 输出端 | Output Intent / Output Sink | Structured output request and its delivery implementation (text/speech/image/actions/devices/webhooks, etc.) |
| 智能体运行时 | agent runtime | Model-driven runtime actor with context/tools/sessions (chat is one scenario, not the limit) |
| 组合包 | flavor | Preset combination of kernel and modules |
| 依赖中枢 | Depot | Unified dependency declaration, resolution, fetching and mounting |
| 能力协商 | capability negotiation | Adapters declare capabilities; feature modules degrade accordingly |
| 可逆副作用 | reversible effect | All resources registered by a module roll back in LIFO order on unload |
| 隔离档 | isolation tier | in-process / worker / process |
| 契约 | contract | Versioned service interface |
| 演进预留 | evolution headroom | Reserved contracts, capability negotiation and fallback points for future platforms/modalities/output sinks, without pre-building features |
| 发布通道 | release channel | snapshot / stable / lts; module channels edge / stable |

## 2. Architecture

### 2.1 Layers

```
Distributions   CLI · WebUI · desktop · DSH plugin · mobile · server
Shells          host-node · host-desktop · host-dsh · host-android · host-ios
UI modules      ui-cli · ui-web · ui-desktop · ui-mobile · ui-dsh
Modules         adapter · ai-provider · agent · feature · storage · panel · tool
Kernel          @roost/kernel (headless, UI-free, shell-agnostic)
Host API        injected by shell: net · fs · crypto · timer · SQLite · notify; spawn desktop only
```

### 2.2 Kernel responsibilities

Module container (`apply(ctx, config)`, `provides` / `requires`, reversible effects, fiber state machine `PENDING → LOADING → ACTIVE → UNLOADING → DISPOSED`; config hot reload runs as four steps — preflight the new config, then switch routing, then finish in-flight turns of the old instance, then release resources, without restarting the process; a failed preflight keeps the old instance, and permission revocation takes effect before remaining turns continue; summary compression must not change semantics); unified message model (`Message{ segments[] }` with extensible segment types and adapter `capabilities`); sessions and routing with schema-driven config; message pipeline with explicit event semantics (emit / serial / parallel / waterfall); base services (scheduler, logging, i18n, storage abstraction — KV / file / SQL / vector detailed below, HTTP client, secrets, updater, HTTP host, metrics); marketplace (signed index, semver, lockfile, dependency install, SHA256).

Storage abstraction layers:
- **KV**: `storage.kv@1` (`@roost/storage-sqlite`), namespace-key UTF-8 string values only (no large binaries).
- **File (`files.store@1`)**: default reference implementation `@roost/filestore` (`kind: storage`), contract types (`FilesStoreService`, `FileRef`, `PutOptions`, `StoreStats`, `FileStoreBackend`) in `@roost/sdk`; architecture and security in [ADR-0006](../adr/0006-filestore.en.md) and [R-010](../../rules/R-010-file-storage.en.md) (details in [boundaries.en.md](../conventions/boundaries.en.md) §9):
  - Layout: content-addressed by SHA-256 of logical uncompressed payload at `<dataDir>/filestore/blobs/<2>/<2>/<sha256>` (10-byte `magic "ROFS" + version + codec + flags` header + payload; write-once atomic non-overwriting commit, streaming read-time hash verification); index in `<dataDir>/filestore/files.sqlite` (`filestore_file`/`filestore_asset`/`filestore_usage` plus `filestore_blocklist`), never binary BLOB columns.
  - Identity and retention: opaque `FileRef` per logical `asset` (with `kind`, `filename`, `contentType`, origin and opaque JSON `meta`) sharing `file`/blob on dedup; retention hangs on `usage` (modules `retain`/`release` only their own `owner`/`refKind` usages) so referenced assets are pinned and only `usageCount === 0` assets expire per-kind `{ ttlMs, maxBytes, maxFileBytes, maxEntries }` via `sweep` (open `FileKind` set with `KNOWN_KINDS` and `temp` fallback), removing `file` rows only with zero `asset` references; `dryRun` is exact and side-effect-free.
  - Security and boundaries: `quarantine` blocks reads and persists a `sha256` anti-replay blacklist (automatic on read-time corruption); rejects path traversal/symlink escape, MIME magic mismatch and default HTML/SVG active content; per-instance `dataDir` plus `scope_id`/`owner`/`kind` isolation. `put` takes only `bytes`/`stream` (streaming I/O; no URL fetching, transcoding, OCR or vector search inside filestore).
  - Backends and evolution headroom: bytes go through `FileStoreBackend` (`put/get/delete/stat/list`, default `file` backend from the host, Node `host-node` today; `s3` later without changing `FileRef`). `codec:"zstd"`, `encrypt:true`, `versionOf`, `retentionPolicy` callbacks and `list.meta` filters are contract-only reservations rejected with `002`; `onFileEvent` is a local synchronous callback list now (kernel event bus later). InputEnvelope / OutputIntent media references carry `FileRef` rather than raw binaries; the module-level I/O abstraction and evolution path are defined in [ADR-0007](../adr/0007-io-abstraction.en.md) ([Chinese](../adr/0007-io-abstraction.md)). Depot's package CAS (`~/.roost/store/<name>@<version>/<sha256>/`, §2.7) serves rebuildable dependencies with separate directories and lifecycles and is never swept by filestore; SQL holds structured rows (`host.sql`), and vector indexes belong to `memory`/future search modules consuming `stat`/`list`/`get`.
- **SQL**: `host.sql` SQLite (used by `storage.kv@1` and `files.store@1` for relational metadata and transactions, never raw file payloads).
- **Vector**: owned by `memory` / dedicated search modules (never built into filestore).

### 2.3 Layered dependency policy

| Layer | Constraint | Contents |
|---|---|---|
| L1 kernel + base modules | Zero npm dependencies; Node ≥ 24 (LTS) | `@roost/kernel`, `host-node`, `host-dsh`, `ui-cli`, `ui-web`, `adapter-qq-official`, `ai-provider-openai-compatible`, `agent-core`, `agent-command`, `storage-sqlite`, `depot`; Node built-ins and Web standards only, with `node:*` imports constrained by the L1 allowlist (see below and ADR-0001); other built-ins are later-phase targets |
| L2 extension modules | May declare dependencies, installed into data directory by the installer | npm packages, native prebuilds, binaries (ffmpeg, Applio), assets (models, voices, fonts) |
| L3 shells | Ship their own runtime | `host-desktop` bundles runtime; `host-android` / `host-ios` embed a JS engine; `host-node` installer may bundle a portable runtime |

L1 packages must have empty `dependencies` (workspace refs only); direct `node:*` imports follow the L1 allowlist (identical to `NODE_ALLOWLIST` in `scripts/check-l1.mjs` and ADR-0001): `host-node` and `cli` may import all `node:*`; `depot` only `node:crypto`; `ui-cli` only `node:fs` / `node:path`; `ui-web` only `node:http` / `node:fs` / `node:path` / `node:url` / `node:os`; all other packages (including `kernel`, `sdk`, adapters and `test-kit`) never import `node:*` directly — all access goes through `ctx.host.*` (Host API), while `host-android` / `host-ios` implement the same Host API with native bridges (`storage-sqlite` uses `node:sqlite` on `host-node` and a native bridge on mobile). Built-ins listed in earlier drafts such as `node:net`, `node:tls`, `node:zlib`, `node:worker_threads` and `node:test` are later-phase targets and remain forbidden until added to the allowlist. Node version floor is 24 (LTS), a hard requirement; versions below 24 are unsupported (the legacy line's JSON-storage fallback is historical and does not apply to the new line), validated on release artifacts with Node 24 LTS. `node:sqlite` is in release-candidate stage at Node 24.15, so `storage-sqlite` keeps `better-sqlite3` as an optional L2 backend. **TypeScript release rule**: under Node 24 defaults, `.ts` files containing only erasable types run in plain directories but fail when loaded through a `node_modules` package entry (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`); therefore TypeScript is the single source of truth, **`tsc` emits JS release artifacts into `dist/`**, tests run TypeScript sources directly through the type-stripping loader with coverage accounted on TS sources, and `dist/` is used for releases, CLI smoke tests and tests-audit; no JS copies of sources are kept, so no second source of truth exists. **Frontend dependency boundary**: "L1 zero dependencies" means zero external runtime dependencies on the backend; frontend build dependencies (React etc.) ship as static assets and are audited normally; the no-third-party-import rule applies to L1 backend packages and kernel only. `silk-wasm` stays optional via Depot; without it voice messages degrade gracefully.

### 2.4 Module kinds

`shell` (process entry, Host API, packaging, updates, permission prompts), `ui`, `adapter`, `ai-provider`, `agent`, `feature`, `storage`, `panel`, `tool`. See the Chinese edition §2.4 for the full table.

### 2.5 Platform gating

Manifests declare `platforms` and `permissions` (`net`, `fs:data`, `spawn`, `native`, `notify`). Modules requiring `spawn` (ffmpeg, Applio, local TTS, local models) are desktop-only; mobile installs pure-JS/network modules or cloud alternatives.

### 2.6 Shells and out-of-the-box experience

| Shell | Form | Runtime | Extra dependency for users |
|---|---|---|---|
| `host-node` | CLI / daemon / Docker | Node ≥ 24 or bundled portable runtime | none |
| `host-dsh` | DSH plugin | DSH runtime | none |
| `host-desktop` | Win / macOS / Linux app | bundled runtime (Tauri 2 preferred; Linux WebView differences verified in CI) | none |
| `host-android` | Android app | embedded JS engine (QuickJS-ng / Hermes candidates, PoC-decided) | none |
| `host-ios` | iOS companion app | JavaScriptCore / QuickJS (no JIT) | none |

Desktop and mobile installers ship runtime, default Flavor modules and preset dependencies; the user completes three steps: platform credentials (or QR), model API key, start chatting. `host-node` and `host-dsh` require only the host runtime and download no third-party packages.

### 2.7 Depot (central dependency management)

Four stages: **declare** (one `deps` schema with `npm` / `native` / `binary` / `asset`, `optional`, `platforms`, `provides`), **resolve** (one `roost.lock` per instance; version selection solves each consumer's constraints — intersecting ranges pick the highest common version, disjoint ranges coexist or report an explicit conflict rather than collapsing by major; lockfile records consumer and exact version; current platform artifact only; first release may rely on pre-resolved lockfiles and verified artifacts), **fetch** (signed official Depot index → official CDN → npm registry → system-installed → offline bundle; uniform `Artifact`; verify and fail over; parallel downloads; install scripts never executed; `binary.install` requiring external commands needs `spawn` consent), **mount** (content-addressed global store `~/.roost/store/<name>@<version>/<sha256>/`, shared and deduplicated; instances mount by lockfile via junction/hardlink; mobile uses app-private directory; kernel loader injects dependencies (ESM bare specifiers resolved to the store via Node customization hooks `module.register` against the lockfile, falling back to a per-instance symlink tree where hooks are unavailable); `roost deps gc` reclaims unreferenced entries).

Commands: `roost deps status | install | verify | repair | prune | gc | export | import | why | autoremove | cleanup`, plus `roost module pin`. Mirror logic, pack scripts and index building are consolidated into the zero-dependency `depot` package and the `roost-depot` CLI. Development side uses a workspace with a single version catalog, shared build config and changesets.

### 2.8 Isolation tiers and permissions

| Tier | Mechanism | Applies to |
|---|---|---|
| in-process | Same JS context; controlled `ctx.*` only; reversible effects | Official modules, built-ins, L1 |
| worker | `node:worker_threads` + RPC; crash isolation, timeout kill, memory cap | Crash/resource isolation for trusted modules (not a security boundary); mobile refuses modules needing an unsupported tier |
| process | Child process, line-JSON over stdio; heartbeat, timeout, resource quotas, separate data directory | `spawn` modules, heavy dependencies, strong isolation requests |

**Trust policy (0.x)**: only trusted code runs by default (official, built-in, reviewed and signed modules); workers and ordinary subprocesses are not security boundaries (Node workers retain most Node APIs); opening untrusted plugins (from 1.x) requires restricted identity, OS-level isolation and permission-proxied calls; hosts below the declared minimum isolation refuse to load and mobile keeps only safe features without lowering the requirement; dynamic UI scripts are limited to fully trusted sources with signature verification and separate execution grants; revocation rejects subsequent requests and defines termination or invalidation of in-flight tasks. Permissions are declared in manifests, granted per item at install time into `permissions.json`, revocable in the panel, and enforced by kernel proxies: `net:hosts[]`, `fs:data`, `storage`, `secrets:names[]`, `spawn:binaries[]`, `notify`, `schedule`, `clipboard`. Sensitive actions require confirmation and are audited; unsigned modules load only in developer mode. Mobile host bridges omit `spawn` and arbitrary path access. **Async contract**: all cross-module service interface methods must return a Promise so worker/process proxies can forward them; synchronous methods are in-process internals only and never appear in the public `@roost/sdk` contracts.

### 2.9 Compatibility and contract evolution

Three contract layers: `engines.kernel` (compatible kernel API range declared by the module), `service@major`, `adapter.capabilities`; the manifest `api` field is the manifest schema version, independent of product version and kernel API version; incompatible modules are refused with migration guidance; compatibility matrix (kernel N × latest three minor official modules); adapter capability negotiation; deprecation warnings for two minors before removal; schema-versioned data with transactional migration and backup; `roost import --from qq-bot-roost | dsh-roost`; optional legacy compatibility shim; `roost api-check` blocks breaking public API changes without a major bump.

### 2.10 Performance budgets

| Metric | Target |
|---|---|
| `host-node` + `lite` cold start | ≤ 800 ms |
| `host-desktop` interactive window | ≤ 1.5 s |
| `lite` resident memory | ≤ 120 MB; ≤ 10 MB per additional official module |
| `host-desktop` whole-app resident memory (WebView + kernel + subprocesses) | ≤ 200 MB; sampling covers WebView, kernel and subprocesses; Tauri Node sidecar packaging, exit and recovery must be defined |
| Message link overhead (excluding platform and model) | P95 ≤ 15 ms; end-to-end overhead target ≤ 100 ms |
| AI streaming first byte forwarding | ≤ 50 ms |
| WebUI first paint | ≤ 500 ms |

Techniques: lazy module activation; structured message segments; connection pooling; WebSocket single connection with backoff; SQLite WAL, prepared statements, batched transactions, time indexes; dedup LRU and capability cache; per-session queues, concurrency caps and token-bucket backpressure; heavy work in worker/process; built-in metrics with opt-in OTLP export; `roost doctor`.

### 2.11 AI-friendly design

Root and per-package `AGENTS.md`; generated `docs/CODEMAP.md`; bilingual `llms.txt` / `llms-full.txt`; JSON Schemas under `@roost/sdk/schemas/`; generated `docs/api/`; error codes `ROOST-E-<domain>-<number>` with zh/en text, hint and docs link; `--json` output for `roost inspect / explain / doctor`; fixed module directory layout; named exports, no globals, no implicit side effects, no cross-module relative imports; 800-line file cap; `@generated` headers; manifest `aiHints`; scaffold with contract tests; `roost test` runs type check, unit, contract, simulated-AI regression and benchmarks; breaking changes ship with codemods or migration docs.

### 2.12 Bilingual (Chinese / English)

Paired docs (`foo.md` + `foo.en.md`), site routes `/zh` and `/en`, bilingual `llms.txt`; `check-docs-i18n` verifies English counterparts, heading structure, code-block counts and links; `docs/GLOSSARY.md` + `GLOSSARY.en.md` define the only accepted translations; kernel `ctx.i18n`, module `i18n/zh-CN.json` and `en-US.json`, manifest titles/descriptions/config labels via keys; bilingual UI, CLI (`--lang zh|en`, `ROOST_LANG`), errors, install wizard, marketplace cards and Flavor names; prompt language decoupled from UI language; `check-i18n-keys` enforces key parity; lint forbids hardcoded user-facing text; identifiers, package names, error codes, commit prefixes and branch names in English; public API JSDoc bilingual.

### 2.13 Contributor experience

`pnpm i && pnpm dev` on all platforms; `roost dev` sandbox with hot reload and `adapter-sandbox` (fake platform, no real credentials); bilingual `CONTRIBUTING`, `CODE_OF_CONDUCT`, `GOVERNANCE`, four tutorials under `docs/dev/`; issue templates and labels (`good first issue`, `help wanted`, `area:adapter`, `lang:en`, `lang:zh`); PR checklist (bilingual sync, generated artifacts re-run, contract tests, no perf regression); staged CI feedback (lint+type ≤ 1 min, unit ≤ 3 min, full ≤ 10 min); 48-hour first response (general PRs; security reports follow the §2.17/§6.3 timeline: 24h confirmation, 72h initial assessment); `roost publish` one-command packaging, signing and index submission; automated `CONTRIBUTORS.md`; translation contribution channel.

### 2.14 Automation and generation

Single sources of truth (source, manifests, changesets, glossary) + generated artifacts committed + `check:gen` re-run with no diff. Currently generated and checked: `docs/CODEMAP.md` (`pnpm gen:codemap`), `docs/index.json` (`pnpm gen:docs-index`, front-matter docs under `docs/`) and `docs/commands.json` (`pnpm gen:commands`). Planned-target generators and artifacts: `docs/api/`, SDK JSON Schemas, marketplace index, `SHA256SUMS`, `CHANGELOG.md` / `RELEASE_NOTES.md`, version badges, multi-platform installers, `llms.txt` automation, docs site, `CONTRIBUTORS.md`, i18n checks, dependency upgrades, release pipeline. PR pipeline staged; changesets bot opens the Version Packages PR after main merge; **release PRs are merged by maintainers**; release Action then tags, writes notes and checksums, builds installers, updates the market index and deploys docs; nightly runs benchmarks, compatibility matrix, sandbox + simulated-AI smoke and link checks. Generators have snapshot tests; `@generated` files cannot be hand-edited. Human decisions remain: contract / permission / license changes, merging release PRs, signing keys, review approvals.

### 2.15 Multiple implementations per capability

Versioned service contracts (`memory@1`, `tts@1`, `asr@1`, `ai.chat@1`, `adapter@1`, `ui@1`, `storage.kv@1`, `files.store@1` (§2.2 file layer), `identity@1`) defined in `@roost/sdk` with contract tests. Multiple implementations coexist (e.g. `memory-sqlite` / `memory-vector` / `memory-json` / `memory-cloud`; `tts-edge` / `tts-piper` / `tts-gpt-sovits`; `ai-openai` / `ai-anthropic` / `ai-ollama`). Marketplace groups by capability; Flavor picks only the default. Instance config `services: { memory: "memory-vector", tts: ["tts-piper", "tts-edge"] }` selects primary and fallback chain; `roost service list/set`; switching hot-reloads, data migrates via implementation `migrate(from, to)` or `roost data export/import`. If multiple providers exist and nothing is configured, the kernel errors with candidates instead of silently choosing. Contract versions can coexist during transition. The session service is also multi-implementation: `session-builtin` (standalone: one session per group / private chat, SQLite-persisted) and `session-dsh` (DSH plugin form: one group maps to one DSH session, identical semantics to the original plugin), selected via `services.session` (§5.12). Service instances may also be multiplied: the same capability may run as several named instances with per-module or per-session config overrides (precedence: session override > group config > instance default), state isolated between instances, and multi-instance coexistence covered by interaction scenarios (§2.29). Identity and memory linking are also multi-implementation: `identity@1` defaults to `identity-registry` (explicit binding for permission/audit); `person@1` (or the memory service's association capability) defaults to `memory-link` (AI-manageable reversible links with propose/confirm/revoke), with optional `identity-federated`, `person-graph` and `identity-none`; see §5.13.

### 2.16 Open-source reuse first

Order: `wrap → adopt → fork → rewrite` (last resort requires ADR). Decisions recorded in `docs/reuse-decisions.md` and machine-readable `docs/upstreams.json` (project, URL, license, scope, pinned commit, sync policy) — both are planned-target files, tracked in reviews until created. Candidate reuse: Vercel AI SDK / MCP SDK (AI); grammY, discord.js, @slack/bolt, matrix-js-sdk, Satori (adapters); `node:sqlite`, drizzle-orm / kysely, sqlite-vec (storage); sharp, markdown-it, silk-wasm, ffmpeg (media); whisper.cpp, faster-whisper, sherpa-onnx, piper, GPT-SoVITS, CosyVoice, Applio (speech/singing); Playwright (browser); SearXNG (search, external service); Tauri 2 / Electron / QuickJS-ng / Hermes (shells); zod, vitest, i18next, changesets, REUSE (tooling); existing assets: aurabot V2 (MIT), qq-bot-roost, dsh-roost, plugin repo, dsh-roost-personas. Licenses are reference values; verified by `roost audit --licenses` at integration. Never self-build: SQLite drivers, HTTP/WS clients, Markdown rendering, crypto, image codecs, ASR/TTS inference engines, browser automation, platform protocol SDKs.

### 2.17 License compliance and attribution

- **Main license (decided)**: kernel, official modules and `@roost/sdk` use **MPL-2.0** (file-level copyleft). Legacy repositories (qq-bot-roost, dsh-roost, plugin repo) keep AGPL-3.0-only for released versions; new-line code owned by the copyright holder is relicensed to MPL-2.0. Rationale: modifications to MPL files must be published; larger works (Flavors, proprietary modules) may be combined freely including in-process; §3.3 secondary licenses make MPL code consumable by GPL-2.0 / GPL-3.0 / LGPL / AGPL; §2.1(b) patent grant; no AGPL-style network source obligation. Obligations: modified MPL files published under MPL (`sourceUrl` + source repo); distributions include MPL text and source acquisition instructions.
- **Outbound**: core, official modules, SDK = MPL-2.0; docs CC-BY-SA-4.0 (or CC-BY-4.0, pending); examples MPL-2.0 or MIT; About page shows MPL text, source link and third-party notices.
- **Inbound**: allowed MIT / ISC / BSD-2/3 / Apache-2.0 (keep NOTICE, mark modifications) / 0BSD / Unlicense / CC0 / MPL-2.0 (keep headers, publish file changes); LGPL only dynamic link or separate process with replaceability; GPL-2.0-only / GPL-3.0-or-later / AGPL-3.0 as separate modules or processes (merging into official repo requires review and distribution under the corresponding copyleft). Forbidden in official repos: SSPL, BUSL, Commons Clause, non-commercial, no license; models and assets are labeled separately and NC assets never enter default Flavors. GPL tools only invoked as separate processes; external protocol implementations only integrated at protocol boundary.
- **Attribution**: SPDX headers (`// SPDX-License-Identifier: MPL-2.0` for own code, original license for third-party); ported files note project, URL, commit, original license and copyright; module packages contain `LICENSE`, `NOTICE` (when upstream has one) and `CREDITS.json` (`{upstream, url, license, commit, authors, modified}`); manifest requires `license`, `upstream`, `attribution`; `pnpm gen:notices` generates `THIRD-PARTY-NOTICES.md`, in-app license page (`roost licenses`) and docs license page, shipped with releases; assets require `license`, `source`, `author`; gates: `roost audit --licenses` (unknown/incompatible license, missing NOTICE, missing attribution, missing `sourceUrl` for MPL/GPL → block), `reuse lint`, `gen:notices` consistency; `upstreams.json` pins commits and licenses, license changes trigger manual review.
- **Per-module licensing (allowed, including proprietary)**: MIT / Apache-2.0 / BSD / ISC / 0BSD / MPL-2.0 / LGPL → in-process, worker, process allowed; proprietary / closed / source-available (BUSL, SSPL, Commons Clause) → allowed in any tier, marked `non-oss`, install requires explicit trust; GPL-2.0-only / GPL-3.0-or-later / AGPL-3.0 → allowed with combined-work obligation notice (AGPL modules must offer source); no license → forbidden. File-level copyleft constrains only MPL files; module packages may be proprietary as larger works; the isolation tier is chosen by trust and capability (third-party-default-worker is a target state for 1.x after untrusted plugins open; 0.x runs trusted code only, `spawn` or heavy dependencies use process), decoupled from licensing. Manifest: `license` (SPDX), `licenseClass`, `sourceUrl`, `attribution`. Marketplace shows license badges and source links, install confirmation shows license and permissions, OSI-only filter, license-change warnings with version pinning. `roost audit --licenses` validates the matrix; proprietary modules without `non-oss` are rejected.
- **Official Flavor license boundary**: official Flavors contain only permissive, MPL-2.0 and proprietary (`non-oss`) modules; **GPL/AGPL modules are installed by users themselves and never enter official Flavors**, preventing official distributions from becoming wholly copyleft; `roost build` warns about combined-work obligations when a user-selected bundle includes GPL/AGPL modules.
- **Relicensing check**: before porting legacy-line code (qq-bot-roost / dsh-roost / plugin repo) into the new line and relicensing it to MPL-2.0, verify copyright ownership of historical contributions; files containing external contributor code keep AGPL or require permission before relicensing.
- **Disclaimer**: engineering policy only, not legal advice; compliance confirmation required before public release.

### 2.18 Distribution channels and updates

Windows: GitHub Releases installers, winget, scoop, portable; macOS: notarized DMG, brew tap; Linux: AppImage, deb, rpm, apt repo, AUR, Flatpak, Snap; server: Docker (GHCR), `host-node` portable (Node SEA single executable, to be validated); Android: APK direct then stores; iOS: TestFlight then App Store (store build ships built-in modules only); modules and Flavors: official and community feeds (`roost feed add`). Staged rollout 5% → 25% → 100% with automatic rollback on failed health checks; `roost yank` circuit breaker; version pinning; signed artifacts with provenance and SHA256; updates never overwrite data directories; all channels derived from one release Action and one artifact set.

### 2.19 Core language and runtime

**Decision**: TypeScript (strict) on Node ≥ 24 (LTS) for kernel and all modules; CPU hotspots offloaded to Rust (napi-rs) / WASM / separate processes, never a core rewrite. Rationale: highest development efficiency (existing ~40k lines of TS/JS, 30 MIT aurabot modules, AI writes TS best, types as docs, one language across kernel/modules/UI/adapters); runtime is sufficient because bot workloads are I/O-bound (link overhead P95 ≤ 15 ms), bottlenecks are platform APIs and model latency; Node 24.12 made TypeScript type stripping stable — TypeScript remains the single source of truth, `tsc` emits `dist/` release artifacts, tests run TS sources directly with coverage accounted on sources, and `dist/` serves releases and CLI smoke; the same JS runs on QuickJS / Hermes / JavaScriptCore for mobile shells. Rust is introduced only when profiling shows a hotspot above 20% CPU after TS optimization; Bun is an optional `host-node` runtime (`roost --runtime bun`), not the baseline; Rust/Go kernels and Python are rejected.

### 2.20 Documentation layout and AI-readable indexing

- **Storage**: Markdown (UTF-8, LF), one topic per file, ≤ 400 lines for ordinary documents (the plan main text `type: plan` and the English summary `type: plan-summary` are exempt); stable heading hierarchy, Mermaid for diagrams; YAML front-matter (`id`, `title`, `lang`, `type`, `status`, `updated`, `tags`, `summary`, `related`) applies to structured docs under `docs/` and to package READMEs that carry front-matter; root `README` / `CONTRIBUTING`, `AGENTS.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `NOTICE`, root `rules/*` (identified by SPDX comments), the generated `docs/CODEMAP.md` and `scenarios/README.md` are exempt from front-matter.
- **Bilingual pairs**: `foo.md` (`lang: zh-CN`) and `foo.en.md` (`lang: en`) exist as pairs; the English document id is the Chinese id + `-EN` (e.g. `GLOSSARY` / `GLOSSARY-EN`, `ROOST-PLAN-001` / `ROOST-PLAN-001-EN`); `related` links both directions; the English side points to the Chinese id via `translationOf`. `translationOf` currently covers the `docs/` pairs and completed package READMEs (e.g. `host-android`); other package README pairs rely on `related` until unified. Plan main text and summary length, numbering, cross-references and heading rules follow this section, and differences resolve in favor of the Chinese main text.
- **Layout**: current reality is `docs/` (concepts and architecture, including `docs/adr/`, `docs/conventions/`, `docs/plan/`, `docs/postmortems/`), the root `rules/` (rule library) and `docs/GLOSSARY.md` / `docs/GLOSSARY.en.md` (glossary); `docs/dev/`, `docs/api/`, `docs/rfcs/`, `docs/policies/`, `docs/operations/`, `docs/parity/`, `docs/reports/`, `docs/reuse-decisions.md` and `docs/upstreams.json` are planned-target directories/files and are not authoritative until created.
- **Indexing (three layers)**: ① `llms.txt` at repo root (per llmstxt.org) — task-grouped links and hard-constraint summary (bilingual `llms.txt` and `llms-full.txt` are target state); ② generated `docs/index.json` (`{id, title, lang, type, status, updated, tags, summary, related, path, hash}`) covering the front-matter documents under `docs/` (excluding `docs/CODEMAP.md`; root docs, `rules/`, package READMEs and `scenarios/README.md` are out of scope today) — `docs/glossary.json`, `docs/adr/index.json`, `docs/rfcs/index.json` and `docs/CODEMAP.json` are target-state artifacts that do not exist yet; ③ `AGENTS.md` routing tables reference document ids (per-package `AGENTS.md` is target state).
- **Gate `check:docs` (currently enforced)**: root pairs (README / CONTRIBUTING), zh/en pairing under `docs/` and `rules/`, required `docs/` front-matter fields (`id`, `title`, `lang`, `type`, `status`, `updated`, `summary`), `lang` values (zh-CN / en), English id equal to the Chinese id or the Chinese id + `-EN`; relative link existence and heading anchor validation (ignoring fenced/inline code and external URLs, rejecting `../` escapes, supporting percent encoding and CJK heading slugs), banned process traces across `*.md` and `llms.txt` (private paths, process phrasing, obsolete versions/terms and internal task numbers, with an exact exemption for the `dmScope: main` concept "owner's main session"), single latest product-plan version and `docs/GLOSSARY` zh/en term parity, plus README zh/en CodeScene average/hotspot dynamic badges and ci/codecov badges; `docs/index.json` regeneration parity (`pnpm gen:docs-index --check`). Mermaid parsing, file-length limits and `related`/index cross-checks are planned-target items (covered by review today). Docs change in the same PR as code; manifest/schema/CLI changes without matching reference doc updates are blocked.
- **AI reading path** (written into root `AGENTS.md`): `llms.txt` → `docs/index.json` → `AGENTS.md` routing table → edit → test self-verification; reference large documents by `id` rather than copying.

### 2.21 Code quality and coverage (CodeScene + Codecov)

- **Tooling**: CodeScene (code health analysis, change-set quality gates, hotspots and coupling, exposed to AI via CodeScene MCP for pre-edit score, pre-commit safeguard and pre-PR change-set analysis) and Codecov (coverage upload, per-package flags and components, PR comment and status checks).
- **CodeScene gates**: every PR triggers analysis; change-set CodeHealth must not degrade (no degraded files); new files in core packages (`kernel`, `sdk`, `depot`) target CodeHealth ≥ 9.0; file-size and complexity thresholds enforced by both CodeScene rules and lint; hotspot files reviewed quarterly. Core-code workflow: `code_health_score` before editing → `pre_commit_code_health_safeguard` before commit → `analyze_change_set` before PR.
- **Codecov gates**: currently enforced — default project only in `codecov.yml`: project ≥ 80% (threshold 1%), patch ≥ 85%; `pnpm test:coverage` accounts coverage on `packages/*/src/**/*.ts` and uploads lcov. Per-package flags (`kernel`, `sdk`, `depot`, `host-node`, `adapter-qq`, `ui-web`, `providers`), Cobertura reports and the core-package (kernel / sdk / depot) project ≥ 90% target are planned-target items. Exclusions limited to generated code, type declarations, tests and benchmarks; changes to `codecov.yml` exclusions require CODEOWNERS review.
- **Gate levels (enforced now vs planned)**: CI currently runs `install --frozen-lockfile → build → test:scenario → typecheck → check:gen → check:gates → test:coverage` and uploads to Codecov (upload steps `continue-on-error`); the required branch-protection checks are `test`, `CodeScene Code Health Review (main)` (provided by the CodeScene GitHub App) and `codecov/patch`. A standalone CodeScene CI step, per-package Codecov flags and the core-90% target are planned-target items, as are nightly health/coverage trend reports; the `check:docs` consistency gate (links/anchors, banned traces, version/terminology and badges) is already enforced in `check:gates`.

### 2.22 Frontend architecture and UI extension (decoupled backend, theming, plugin UI)

- **Backend/frontend separation**: backend exposes only versioned APIs — `/api/v1/*` (REST/JSON, OpenAPI 3.1 generated and CI-checked), `/api/v1/events` (WebSocket/SSE: messages, status, logs, task progress), `/api/v1/ui/registry` (UI contributions of enabled modules), `/api/v1/ui/actions/<module>/<action>` (declarative page actions with permission checks and audit), `/api/v1/ui/assets/<module>/*` (static assets, hashed and signed). The frontend is an independent build artifact; `ui-web`, `ui-desktop` (Tauri WebView) and `ui-mobile` share the same APIs and UI registry; `ui-cli` does not consume the registry; third parties may build their own frontend on the same APIs.
- **Type chain**: backend routes/schemas (zod) → OpenAPI → generated `@roost/api-client` (TypeScript types and client); `roost api-check` detects breaking HTTP API changes under the same gate as the SDK. Auth: session token and one-time UI tokens; every action is re-authorized on the backend — hiding in the UI is UX, not security.
- **Theming**: design tokens as CSS variables with semantic names (color, spacing, radius, typography, shadow, density, motion, light/dark); a theme is a token set (JSON). Built-in light, dark, follow-system, high-contrast; users edit tokens in the panel and export/import theme packs (`roost theme export/import`); modules contribute scoped token fragments. Module UI must use tokens and `@roost/ui` components; hardcoded colors and global selectors are forbidden; isolation via CSS Modules, Shadow DOM or scoped prefixes. The whole frontend is replaceable (`ui-web` is itself a module).
- **How plugin UIs are added (three tiers)**:

| Tier | Form | Applies to | Isolation | Experience |
|---|---|---|---|---|
| Declarative (preferred) | Manifest declares `ui.pages` / `ui.widgets` / `ui.slots`; pages described in JSON Schema / DSL (forms, lists, charts, cards, buttons bound to `ui/actions`); host renderer | Config pages, status cards, lists, charts, settings forms (most modules) | No scripts; safe and theme-consistent | Identical to host |
| Remote ES module (micro-frontend) | Module ships `ui/entry.js` (ESM with shared `@roost/ui` and runtime as externals); host dynamically imports and mounts into slots | Official or reviewed modules needing rich interaction | Shadow DOM and restricted API | Near-native |
| iframe sandbox | Module ships its own HTML/JS page; host embeds via iframe with postMessage RPC and one-time tokens | Third-party/community modules; legacy `page.html + actions` shim | Full style/script isolation | Slightly degraded, acceptable |

- **Registration and rendering**: kernel starts → collects `ui` contributions of enabled modules → `ui-web` fetches `/api/v1/ui/registry` → renders by slot (sidebar, dashboard cards, settings tabs, module config, message actions, command palette) → contributions declare `uiApi` version, `order`/`priority` and `when` (capability, permission, platform) → route conflicts error; disabling or removing a module removes its UI; insufficient permission hides UI and the backend rejects.
- **Shared components**: host provides `@roost/ui` design system (buttons, forms, tables, charts, dialogs, toasts, layout) and `uiApi` version; code contributions declare dependencies instead of bundling React; `uiApi` changes follow contract versioning and the compatibility matrix.
- **DSH form**: `ui-dsh` contributes pages through DSH panel slots supporting only the declarative and iframe tiers initially (the ESM tier is for standalone WebUI and desktop forms); `dsh-edition` panel experience matches the original plugin. Legacy dsh-roost `page.html + actions` extensions are carried by the iframe shim and can be rewritten as declarative or ESM.
- **Baseline stack**: React + TypeScript + Vite + TanStack Query; token-first design system on Radix primitives; static hosting of build artifacts; replaceable (see T-23).

### 2.23 Test system (scenario coverage, visible composition conflicts)

**Principle**: every feature delivery = code + contract tests + scenario cases + interaction tests + scenario docs; tests target as many real-world usage scenarios as possible and make conflicts after module composition visible.

| Layer | Content | Tooling / method | When |
|---|---|---|---|
| Unit | Pure functions, schemas, parsers | Vitest; coverage via Codecov | Every PR |
| Contract | Module ↔ kernel (`service@major`), adapter ↔ kernel, frontend ↔ `/api/v1`, UI contribution ↔ `@roost/ui` (`uiApi`) | Consumer-driven contracts (Pact-style), JSON Schema validation, `oasdiff` / `roost api-check` for breaking OpenAPI changes, Schemathesis-style property checks (no 500s, declared status codes and schemas) | Every PR |
| Scenario (scenario catalogue) | YAML scenarios per feature: `given` (platform, session type, permissions, enabled modules, persona/memory state, model script), `when` (event sequences: messages, timers, recall, joins, concurrency, duplicate delivery, out-of-order), `then` (reply or silence, segments, quoting, mentions, latency window, side effects: memory writes, ledger, panel state, permission denial) | `roost test:scenario` in sandbox: in-memory `createTestHost`, `adapter-sandbox`, `fake-llm` (scripted or recorded replay), virtual clock; scenarios in `scenarios/<module>/*.yaml`; README scenario coverage table | Every PR |
| Composition and interaction | ① **Composition matrix**: dimensions adapter, conversation paradigm, session type, permission, module pairs, platform; pairwise generation (PICT-style) for minimal case sets, 3-way for high-risk pairs; ② **Interaction tests** for known interacting pairs (proactive × group-admin mute, stickers × outbound filter, memory × persona injection, reply decision × cooldown) recorded in `docs/parity/interactions.json`; ③ **Random composition**: random module subsets in sandbox running generic smoke scenarios, asserting no crash, no duplicate replies, no privilege escalation, startup/memory within budget, recording minimal seeds | `roost test:matrix`, `roost test:fuzz-compose` | PR sampling; nightly full |
| Stateful and property tests | Message pipeline, session state, scheduler, Depot resolver: arbitrary command sequences checked against a reference model for invariants — at most one outbound reply per inbound (configurable), zero residual listeners/timers after unload, idempotent duplicate delivery, audit on every permission denial, cooldown bounds | fast-check model-based testing | Every PR (core packages) |
| Fault injection | Network failures, 429 rate limits, model timeouts/5xx, WebSocket reconnect, duplicate/out-of-order webhooks, read-only disk, missing dependencies, worker/process crashes, slow consumers | `roost test:chaos`; asserts readable errors, backoff retry, degradation, session isolation, consistency after recovery | Nightly |
| Differential replay | Recorded real sessions (dsh-roost / aurabot history and model fixtures) replayed on the new framework, comparing key assertions; before/after migration comparison | `roost test:replay` | PR and replacement-line acceptance |
| Model behaviour evaluation | Scripted model for deterministic assertions; real models via evaluation set and judge (rules + rubric) at night and before releases, not blocking PRs; score trends tracked | `roost test:eval` | Nightly / pre-release |
| UI tests | Component unit tests; Playwright E2E for declarative rendering, slot registration, theme switching, iframe sandbox isolation, permission hiding | `roost test:ui` | PR sampling; nightly full |
| Performance and soak | Benchmark budgets; 24-hour soak (multi-group concurrency, leak detection) | `roost test:bench`, `roost test:soak` | Nightly |
| Mutation testing | Core packages (kernel / sdk / depot) to measure test effectiveness; score target ≥ 70% | StrykerJS-style | Weekly |

**Definition of done for a feature**: at least five scenario classes (normal, boundary, permission denial, fault degradation, interaction with other modules); scenario YAML under `scenarios/<module>/` registered in the README scenario table; interaction matrix entries for the module updated; contract changes ship with updated Pact contracts and OpenAPI; tests pass with patch coverage ≥ 85% and no CodeHealth degradation; `roost audit --tests` validates declared scenario count and dimension coverage and blocks on gaps.

**Making conflicts visible**: CI publishes the scenario coverage matrix (module × platform × session type × trigger) and the interaction conflict report (module pairs lacking interaction tests, failing compositions, minimal seeds from random composition); nightly publishes fuzz, chaos, soak and evaluation reports; the panel's "Tests and diagnostics" page shows recent results; failure reports include scenario id, seed and event log.

**Test kit `@roost/test-kit`**: in-memory `createTestHost`, `adapter-sandbox`, `fake-llm` (scripted and recorded replay), virtual clock, fixture factories, snapshot and event assertions; the module scaffold generates scenario and interaction test templates.

**Gates**: `must` — unit, contract, scenario tests at PR level, composition matrix sampling, `roost audit --tests`; `should` (nightly or pre-release) — full matrix, random composition, chaos, soak, real-model evaluation, mutation testing, full UI.

### 2.24 Sandbox environment (near-real full-feature test ground)

- **Composition**: real kernel + real modules (core logic not mocked) + mock platform endpoints + mock model service + virtual clock + isolated test storage. Only platform APIs, model APIs, system clock and network egress are substituted; kernel, modules, pipeline, permissions, storage and panel run production code paths.
- **Mock platform (`mock-platform` with `adapter-sandbox`)**: built-in simulated QQ Official server (WebSocket gateway and REST: send, recall, media upload, 429 rate limits, auth failure, duplicate and out-of-order pushes) plus OneBot, Telegram and Satori simulators; can act as any user, group, channel, admin or unauthorized user; can inject events (message, @mention, recall, join, leave, mute, timer). Protocol mocks are calibrated against recorded real responses and guarded by contract tests.
- **Mock model (`fake-llm`)**: OpenAI-compatible endpoint with scripted responses matched by scenario, recorded replay, latency/timeout/5xx/rate-limit injection, streaming chunks, tool-call scripts and token accounting; real-model evaluation runs separately.
- **Human entry**: `roost sandbox` launches a WebUI "sandbox mode" — a mock chat window on the left to act as users, and event stream, logs, memory, panel and database on the right, with side-by-side expected vs actual diff (§2.25); virtual-clock time travel, state snapshot/restore, module composition and config switching, one-click scenario replay.
- **AI entry**: `roost sandbox --headless --json` and `roost test:scenario`; structured sandbox tools (`send_message`, `trigger_timer`, `recall`, `set_permission`, `install_module`, `snapshot`, `restore`, `inspect_events`, `inspect_store`) with machine-readable output; scenarios orchestrated in YAML/JSON, batch-run with reports.
- **Full-feature, full-command coverage gate**: `docs/commands.json` is generated from kernel and module command catalogs (CLI subcommands, panel actions, message commands); `roost audit --tests` requires at least one sandbox scenario per command and public action and blocks on gaps; sandbox coverage reports list commands, scenarios, pass rate and uncovered items per module.
- **Consistency and safety**: same kernel code path as production with only boundary doubles; listens on `127.0.0.1` by default, never connects to real platforms, never loads real secrets, uses an isolated test data directory with one-click reset; optional real-device smoke (with credentials) supplements nightly runs.

### 2.25 Expected output and comparison (Expected vs Actual)

- **Expectation (`expect`)**: every scenario YAML requires `expect` describing structured expectations — message outputs (segment list: text, image, quote, mention, buttons; segment count and order; silence; target conversation), side effects (memory writes, journal entries, ledger, panel state, scheduled jobs, permission denials and audit records, error codes), time windows (first-byte latency, reply gaps, cooldown under the virtual clock). Two forms: explicit field-level assertions and golden snapshots stored under `scenarios/<module>/__snapshots__/`.
- **Comparison**: deterministic parts (scripted model, sandbox platform) use field-level structured diff reporting missing, extra, reordered and changed items; non-deterministic parts (real models) use structural assertions plus rubric and thresholds compared against baseline trends, flagging regressions only beyond thresholds; differential comparison covers old-framework recorded replay (dsh-roost / aurabot) vs new framework output, before/after migration, and golden diffs between versions.
- **Presentation**: sandbox WebUI shows expected / actual / highlighted diff side by side; `roost test:scenario --diff` emits structured JSON diff; nightly reports summarize new, changed and failing differences.
- **Snapshot approval**: golden changes require review (human or AI-generated review summary, maintainer approval) before being written; unreviewed snapshot changes are blocked; `roost audit --tests` blocks scenarios missing `expect`.
- **Report contents**: scenario id, input event sequence, expected, actual, diff, random seed, module composition, platform and session type, duration; minimal reproduction via `roost sandbox replay <scenario-id> --seed <n>`.

### 2.26 Problem closed loop and self-iteration

- **Principle**: every problem found (defects, test failures, incidents, audit findings, CodeScene/Codecov degradation, performance regressions, AI-discovered issues, user feedback) goes through a closed loop: symptom → root cause → generalization → mechanism fix → codified prevention → verification → measurement. Fixes must remove the mechanism that produced the class of problem, and conclusions become rules, gates, tests and documentation so the project keeps improving itself.
- **Seven steps**: ① reproduce minimally (scenario id, seed, logs, event sequence; replayable in the sandbox); ② root-cause analysis (causal chain, separating direct, mechanism and process causes; scope of impact) into `docs/postmortems/NNNN-*.md`; ③ generalization scan — same code paths, modules, contracts, configs and test gaps, listing affected areas and "checked, no impact" items; ④ mechanism fix (contracts, kernel, tooling, templates, process) rather than point fixes; ⑤ codified prevention — at least one of regression test / scenario / interaction test, lint rule, CI gate, contract check, template or checklist, ADR, documentation; rule entry linked to the postmortem; ⑥ verification — red-to-green regression test, gate proven to block the class of change (mutation-style proof), sandbox and real-device smoke; ⑦ measurement — category, root-cause type, time to fix, recurrence; monthly statistics.
- **Rule library (rules as code)**: root `rules/` entries (id, source postmortem, description, gate/lint/test mapping, effective version); every rule must be executable or checkable; CI gates, `roost audit` rule ids, CodeScene custom rules and lint rules are generated from or reference the library; rule changes require CODEOWNERS review; quarterly review retires or downgrades stale rules.
- **Recurrence detection**: regression tests and scenarios kept for every fixed issue; defect labels include `regression` and root-cause class (e.g. `cause:config-whitelist`, `cause:cache-stale`); a recurring root-cause class triggers a mechanism-level postmortem and a new or stricter gate; a class recurring three or more times escalates to an architecture or process proposal (RFC); post-release signals (crashes, rollbacks, `roost yank`, feedback) feed the next iteration.
- **Self-iteration**: data-driven monthly health report `docs/reports/health-YYYY-MM.md` (tests, scenario coverage, Codecov, CodeScene, benchmarks, fault injection, feedback) listing weak modules, hotspots, uncovered commands and improvement candidates; AI may read `llms.txt`, `docs/index.json`, postmortems and the rule library and submit the "four-piece set" — fix + regression test/scenario + postmortem entry + rule or gate update — but may not modify gates or rules directly (human review required); a retrospective per minor release reviews recurrence rate, scenario coverage, gate interception rate, mutation score, performance trends and AI contribution share, producing the next round of improvements; postmortems, rules and health reports are indexed into `docs/index.json` and `llms.txt` by generators.
- **Gate**: defect-fix PRs must include a regression test and a postmortem entry (small issues may use a comment template but must state root cause and prevention); `roost audit --postmortem` verifies the link between fix and postmortem and blocks when missing.

### 2.27 Privacy and data governance

Data minimization and configurable retention for raw messages, memory, journal, logs and sessions with documented defaults; user data rights via `roost data export-user <user>` and `delete-user <user>` with residual-free verification and group-level deletion; log and error-report redaction of phone numbers, keys, tokens and platform IDs; telemetry off by default (opt-in, aggregate anonymous metrics only); secrets in system keychains (§2.2); optional encryption at rest and for exports and backups; third-party and model boundaries constrained by permissions and audit with data-region disclosure; compliance with platform terms and applicable regulations (e.g. PIPL, GDPR) with bilingual data-processing and privacy documents; export, deletion and redaction scenarios included in the scenario catalogue.

### 2.28 Marketplace module and MCP management module

- **Principle**: the marketplace (browse, search, install, update, remove, publish) and the MCP management service are not built into the kernel; both are ordinary modules. The kernel only provides underlying capabilities (module loading, Depot, signature and permission checks, registry client interface, config schema, audit). Both are removable and replaceable.
- **Marketplace module (`market`)**: multi-source feed management (official, community, team; `roost feed add/remove/list`), index fetching and signature verification, search and categories, install/update/remove/pin/`yank` handling, display of quality tier, permissions, license, platforms and compatible kernel version, publishing (`roost publish`), pre-install permission and license confirmation, review records. CLI commands `roost market search | install | remove | update | info | publish`; a declarative `ui-web` page contributing the `market` route and dashboard cards; desktop and mobile reuse the same module; `ui-dsh` exposes an entry via panel slots. The kernel exposes a `ctx.market` service (index, resolution, transactional install and rollback, permission and signature checks); the market module only orchestrates interaction and never bypasses kernel permissions or Depot. Without the module, low-level `roost module add/remove` and manual feed configuration remain available. Replaceable by official `market`, `market-lite` (CLI and basic list only) or third-party frontends; data sources are separated from installation execution so swapping frontends does not affect installed modules or the lockfile. Install transactions roll back on failure; unsigned or untrusted-feed modules require explicit trust; the market module's own permissions are minimal (`net` and `storage`).
- **MCP management module (`mcp-server`)**: exposes Roost management capabilities as an MCP (Model Context Protocol) server so MCP-capable AI clients can manage configuration, modules, sessions, logs and diagnostics directly.
  - Read-only means no write operation, not allowed by default; tool discovery and invocation share the same policy. In 0.x only two tools are allowed by default: `roost.status` (redacted status and version) and `roost.module.list` (minimal module list). Other read-only tools (`roost.doctor`, `roost.market.search`, `roost.config.get`, `roost.config.schema`, `roost.adapter.list`, `roost.session.list`, `roost.logs.tail`, `roost.memory.search`, `roost.persona.list`, `roost.permission.list`, `roost.parity.get`) are denied by default and require scoped authorization per caller, bot, session and field.
  - Write (confirm per policy): `roost.module.install/remove/update`, `roost.config.set/validate`, `roost.persona.apply`, `roost.session.rebuild`, `roost.instance.restart`, `roost.feed.add/remove`, `roost.market.publish` (maintainer token required).
  - High-risk (denied by default or human confirmation required): `roost.permission.grant/revoke`, `roost.data.delete*`, `roost.yank`, `roost.license.*`, any `spawn`-class tool, release operations.
  - Policy: `mcp.policy: read-only | ask | trusted` (default `ask`; 0.x defaults to `read-only`). **In 0.x only redacted status, version and module list are open by default**; logs, memory, sessions and config content require separate authorization per caller, bot, session and field; existing desktop client tool authorizations never transfer to external management. Write operations require confirmation in the panel or client, or a trusted token configured by the instance owner; new feeds, installing or updating executable modules, publishing and privilege escalation always require explicit operator confirmation. Tokens bind instance, bot, session and tool allowlist; every call is audited and logs, argument digests and audit results carry no unauthorized raw content. Remote HTTP transport is off by default and requires origin verification plus authenticated local connections (`127.0.0.1` or TLS plus token); local stdio is preferred. Acceptance: a client authorized only for group A cannot read group B, private chats or keys.
  - Single source of truth: MCP tool JSON Schemas are generated from the kernel and module registries and share the source with `docs/commands.json`; `roost mcp serve [--stdio|--http]`, `roost mcp schema`; `roost audit --tests` requires at least one sandbox scenario per MCP tool.
  - Sandbox linkage: `sandbox.*` tools (`sandbox.send_message`, `sandbox.trigger_timer`, `sandbox.snapshot/restore`, `sandbox.run_scenario`) let AI rehearse in the sandbox and then apply to the live instance (`plan` → preview diff → `apply`).
  - Two directions: `mcp-server` makes Roost an MCP server; the MCP client built into `agent-core` makes Roost an MCP client consuming external tools. The two are independent.
- **Testing**: marketplace install, update, rollback, trust and license confirmation run as sandbox scenarios (mock platform plus local test feed); MCP tools have schema validation, policy tests and audit assertions per tool; each `mcp.policy` level has one allow and one deny scenario.

### 2.29 Module granularity, feature packs and dependency cleanup

- **Size budgets (targets vs currently enforced)**: planned targets are three-level budgets — file ≤ 300 lines (kernel core ≤ 400; hard cap 800); function ≤ 50 lines, cyclomatic complexity ≤ 10, cognitive complexity ≤ 15 (shared with CodeScene and lint); module `src/**/*.ts` total ≤ 1200 lines (kernel / SDK / base packages) or ≤ 2000 (feature modules), files ≤ 12, public exports ≤ 20. **Currently enforced**: `check-lines` caps any file at 800 lines; `check-module-size` (invoked via `pnpm check:gates`) enforces base packages ≤ 1200 lines, others ≤ 2000 lines, files ≤ 12 and `index.ts` export statements ≤ 30; manifest `budget` may tighten but never exceed the defaults. Until the tighter targets land, the current gate thresholds are authoritative. Over budget must split: into sibling files first, then into single-responsibility modules (e.g. `test-kit-core` + `test-kit-scenario`). Manifests declare `budget` (`maxSrcLines`, `maxFiles`, `maxExports`); module metadata adds `quality`, `configFlow`, `connectivity`.
- **Feature pack (pack)**: a pack is the delivery unit of a feature (module set + default config + acceptance scenarios) and is orthogonal to Flavors (Flavor = form: shell + UI; pack = capability). A feature may be composed from several single-responsibility modules. `pack.json` declares `id`, `version`, `title`, `modules` (references to published modules and version ranges only — no embedded code), `defaults`, `scenarios`, `provides`, `license`, `maintainer`, `sourceUrl`. Packs run no code (VS Code Extension Pack model); one primary implementation per capability with optional fallback chain; pack module pairs enter the interaction matrix; removing a pack removes only modules whose reference count reaches zero (dry-run first). Commands: `roost pack list | inspect | add | remove | export`; marketplace has a pack section with low-cost review (manifest, config schema, scenarios, license aggregation), signature and pinned ranges; unsigned packs only in developer mode.
- **Dependency cleanup**: Depot distinguishes explicit installs (`roost module add` / `roost pack add`) from pulled dependencies; explicit installs are never auto-removed. `roost deps why <name>` shows the reference chain; `roost deps autoremove` removes orphaned dependencies (dry-run by default, `--force` to execute); `roost module pin` pins a version and blocks auto-cleanup/auto-update; `roost deps cleanup` reclaims old versions and cache (30-day default retention). Uninstalling a module or pack reports orphaned dependencies; cleanup actions are audited.
- **Acceptance**: `check:module-size` blocks over-budget packages; pack schema validation and transactional `roost pack add` (rollback on failure); scenarios for `deps autoremove --dry-run`, `pin`, `why`; multi-instance coexistence scenario; module metadata shown in marketplace cards and `roost audit`.

## 3. Flavors

| Flavor | Shell | UI | Module set | Extra dependency |
|---|---|---|---|---|
| `lite-cli` | `host-node` | `ui-cli` | qq-official + ai-provider + sqlite | Node only |
| `lite-web` | `host-node` | `ui-web` | same as above | Node only |
| `dsh-edition` | `host-dsh` | `ui-dsh` | + `agent-dsh` + dsh-roost module set | DSH only |
| `desktop` | `host-desktop` | `ui-web` + `ui-desktop` | + common features | bundled runtime |
| `companion` | `host-node` / `host-desktop` | `ui-web` | + persona, memory, mood, proactive, stickers, gallery, search | auto-installed per module |
| `creator` | `host-desktop` | `ui-web` | + voice, song-cover, imagegen, video, ffmpeg, browser | heavy deps, desktop |
| `mobile-android` | `host-android` | `ui-mobile` | qq-official + ai-provider + memory-lite + persona | bundled; local bot capability |
| `mobile-ios` | `host-ios` | `ui-mobile` | remote connection and remote panel first; capability promise listed separately | bundled; no local always-on bot promise |
| `server` | `host-node` (container) | `ui-web` (optional) | as needed | Node only |

Users may add or remove modules, `roost bundle export` their combination and share it.

> Marketplace and MCP management are optional modules: `market` and `mcp-server` may be added to any Flavor; `lite-cli` may carry only `mcp-server` as a headless management entry; `desktop` and `companion` include `market` by default; `server` may add `mcp-server` as needed.
>
> Feature packs (§2.29) are orthogonal to Flavors: Flavors decide form (shell + UI + default module set), packs decide capability (module set + default config + scenarios); users combine both, or install modules individually and swap any implementation.

## 4. Migration and lessons

### 4.1 Asset mapping

| Asset | Volume | Destination |
|---|---|---|
| qq-bot-roost `ts-src` (`qq/`, `api.ts`, `gateway.ts`, `webhook.ts`, `endpoints.ts`, `markdown.ts`, `media-store.ts`) | ~17k lines TS | `adapter-qq-official`, message model and media reference |
| `plugin/` loader, market, trust/sign, deps-mirror, updater, semver, npm-registry | same | kernel module loader, marketplace, Depot, updater (rewritten interfaces, retained lessons) |
| `web/` panel, roles/levels/config/ledger/message-bus/pipeline/outbound/reply-auto | same | `ui-web` module and kernel base services |
| `onebot/` | same | community `adapter-onebot` |
| 31 plugins in plugin repo | song-cover, voice-reply, group-admin, persona-*, knowledge, anime-img, imagegen, media-parser, sticker-reply, trpg-forwarder, yunzai-compat, … | `feature` modules; order: echo/dice (template) → group-admin → persona-* → knowledge → sticker-reply → voice-reply → anime-img/imagegen/comfy-draw → media-parser → song-cover → rest |
| dsh-roost 1.5.2 (332 files, ~21k lines, `host.ts` ~16k lines) | large | thin `host-dsh` shell + `ui-dsh` panel contributions + `agent-dsh` bridge + module set (memory-journal, autotelic, persona, gallery, ext-bridge, tasks) |
| aurabot V2 (MIT, 30 modules, 7 adapters, SDK api 3) | reference | contract blueprint and portable module source; keep NOTICE |
| dsh-roost-personas | persona packs | `persona-pack` resource format |
| market, mirror, signing, CI, harness 0.4 | — | reused and upgraded (golden dialogue regression, simulated AI tests, benchmark gates) |

**Legacy line**: qq-bot-roost 1.x and dsh-roost 1.x become feature-frozen LTS (critical fixes and security only) for 6 months after parity; dsh-roost continues as the `agent-dsh` backend. `roost import --from qq-bot-roost | dsh-roost` migrates config, group settings, personas, memory and ledgers.

### 4.2 Lessons codified as rules

Protocol changes affect all downstream → version contracts and compatibility tests first. Whitelist config saving drops fields → schema-generated config, unknown fields preserved. Config snapshot at startup → hot reload via effect re-run. Plugin submodule cache → full hot reload in dev, integrity hash in production. Two mirror implementations drift → single Depot implementation. Per-plugin `node_modules`, Windows rename failures → content-addressed store, reference counting, atomic pointer swap. Runtime copy overwritten by reinstall → program / data / store separation. 16k-line `host.ts` → 800-line cap and enforced module boundaries. TS source vs JS artifacts → TS is the single source of truth, `tsc` emits `dist/` release artifacts, tests run TS sources with coverage accounted on sources, and no JS copies of sources are kept. Fail-closed permission gate aborting whole turns → kernel-level unified permission model with explainable degradation. Port reserved ranges and multi-instance conflicts → probing, random high ports, read back actual port. Embedded source in build artifacts causing CRLF/hash drift → deterministic builds, LF normalization, hash-only artifacts. Comment-based test cheating → comment-stripped assertions, independent probes, red-to-green verification. Dependency install only checks PATH → Depot multi-source chain with system fallback and readable errors.

### 4.3 Industry references

OpenWrt (feeds, ImageBuilder/Firmware Selector, `PKG_MAINTAINER`, snapshot/stable/lts channels, community forum); Homebrew (human review, maintainers not owners, curated namespaces, Tap Trust, self-built bottles with Sigstore attestation, all-the-lints, dependency cooldown); Home Assistant (Integration Quality Scale as executable rules); ESP-IDF / Zephyr / PlatformIO (component manifests, compatibility fields); Rust (release train, RFC, crater); Kubernetes (KEP, OWNERS, deprecation policy); Debian / Arch (Lintian, release blockers, AUR boundary); OpenSSF / SLSA / Sigstore; conda-forge (staged recipes → feedstock repos, bots); nixpkgs (per-package maintainers, OfBorg notification, nixpkgs-review, staging branch); GNOME EGO / Firefox AMO / Obsidian (review queue, public reviews, tiered review); cargo-semver-checks / API Extractor (`roost api-check`); OpenTelemetry; Node SEA and Node LTS cadence; Diátaxis / VitePress i18n / Crowdin; Contributor Covenant / all-contributors / Sponsors; Deno / WASI capability permissions. Details in the Chinese edition §4.3.

### 4.4 Replacement targets and baselines (accepted separately per product)

Three existing products have different versions, data and user expectations and must be accepted separately: **Roost-Desktop 1.0.0** (component lock: DSH 0.2.3-alpha.3, dsh-roost 1.5.0; workspaces, credentials, MCP client config, phone linkage — upgrade drill on a copy of the data directory: workspaces open, tool permissions do not widen, unmigratable credentials list re-authorization prompts); **Roost-apk (Android 0.1.0-alpha.9)** (native Kotlin, per-member model context within a group, offline pending sync, device takeover, encrypted backup — keep local data and member isolation, verify old-desktop/new-phone and new-desktop/old-phone negotiate or explicitly refuse); **dsh-roost 1.5.2 and 1.5.3** (1.5.2 requires DSH ≥ 0.4.0-rc.1; 1.5.3 adds recall recognition, session-rebuild ownership, tool execution checks, per-group dedup — pin host and commit; include 1.5.3 key regressions when 1.5.2 is the comparison point). The existing desktop host does not satisfy the 1.5.2 host requirement; the replacement entry is opened per product only after that product's upgrade and rollback drill passes, and legacy support cutoffs follow the corresponding acceptance results.

## 5. Implementation plan

### 5.1 Order

Principle: complete the minimal basic functions first, then fill in conversation capability with two basic conversation paradigms; next, use "replace dsh-roost" as the first complete product goal to verify the framework can carry all existing capabilities; only after that introduce variations and extensions; finally desktop form, mobile and 1.0.

1. Phase 0: contracts and validations (≈1–2 weeks)
2. Phase 1: basic conversation loop — AstrBot style (0.1)
3. Phase 2: companion conversation — aurabot style (0.2)
4. Phase 3: dsh-roost replacement line (0.3–0.5)
5. Phase 4: desktop software and multiple forms (0.6–0.7)
6. Phase 5: mobile and custom builds (0.8–1.0)
7. Phase 6: 1.0 and ecosystem wrap-up

### 5.2 Phase 0: contracts and validations (≈1–2 weeks)

ADRs (runtime model, Host API, manifest, isolation and permissions, agent runtime, Depot, contract versions, performance budgets, license, repositories); monorepo skeleton; SDK types; **three validations**: ① `host-node` + `adapter-qq-official` QQ private and group @ echo (WebSocket gateway); ② `host-dsh` minimal integration with a supported DSH host running the same kernel; ③ `host-android` shell running the same core logic with storage and lifecycle verified. Other work (documentation, automation, license, quality, migration skeletons, `ui-cli` / `ui-web` / Depot) is staged with explicit effective phases and does not block prototype acceptance; documentation skeleton (`AGENTS.md`, bilingual `CONTRIBUTING`, `GLOSSARY`, `llms.txt`, JSON Schemas, `roost inspect --json` prototype, front-matter and `docs/index.json`); automation skeleton (generators, `check:gen`, changesets, release workflow draft); license skeleton (`REUSE.toml`, `gen:notices`, `roost audit --licenses`, `upstreams.json`, `reuse-decisions.md`); quality tooling (CodeScene onboarding and MCP workflow, Codecov flags and `codecov.yml`); migration framework skeleton (`roost migrate`, versioned steps, backup and rollback).

Exit: the three validations green (and only those three); L1 zero-dependency gate; contract review passed; bilingual docs skeleton and gates; `check:gen` green; license audit gate live; CodeScene and Codecov status checks enabled; migration framework completes a dry run on sample data.

### 5.3 Phase 1: basic conversation loop (0.1, AstrBot style)

Goal: run "message in → trigger routing → model call → reply out" with the minimal module set.

Modules: `host-node`, `ui-cli`, `ui-web`, `adapter-qq-official`, `ai-provider-openai-compatible`, `agent-command` (AstrBot style), `storage-sqlite`, config / roles / owner, logging and metrics.

Capabilities: trigger routing (command prefix, @mention, keyword, private direct, group passthrough — configurable); per-session history with context window trimming, token counting and system prompt; OpenAI-compatible provider (`base_url`, key, model), streaming, timeout retry, readable errors; function calling and MCP client (may land at the end of 0.1); Markdown fallback, long-message splitting, quote replies, rate-limit queue; owner commands, group switches, allow/deny lists, logging; quality gates (CodeScene no degradation, Codecov patch ≥ 85%).

Exit: Node-only `lite-cli` (zero npm install) completes QQ private and group @ conversations; CLI and WebUI behave identically on the same kernel; benchmarks pass; quality gates green.

### 5.4 Phase 2: companion conversation (0.2, aurabot style)

Goal: add persona, memory, mood, proactive behaviour and reply-decision on top of basic conversation, reaching aurabot V2's daily experience.

Modules: `agent-companion` (reply decision, multi-segment, quoting, timing), `persona`, `memory` (sqlite and vector), `mood`, `autotelic` / `proactive`, `filter` / `outbound-filter`, `stickers` / `gallery` (optional), `chat-tools`, scenario aliases in logs.

Capabilities (referencing aurabot V2 chat / memory / persona / mood / purpose / autotelic modules and dsh-roost reply decision, journal and proactive revisit): persona definitions with scenario and group overrides, system prompt assembly, persona language decoupled from UI language; short-term context plus long-term memory (extraction, retrieval, writing), journal and revisit; mood state and purpose drive; reply decision in groups (whether, when, how many messages, whom to quote, whom to mention), busy/idle state and cooldown; proactive speaking from timers and events, revisit, proactive delivery chain; multi-segment direct send, human-like splitting, stickers, quoting, inner thoughts never shown externally; context compression and token budgets; both paradigms coexisting per group or session via `agent-command` or `agent-companion` (§2.15).

Exit: reply decision and proactive chain pass in simulated environment and real QQ smoke; persona, memory and mood take effect; parity with aurabot V2 core conversation experience; benchmarks and quality gates green.

### 5.5 Phase 3: dsh-roost replacement line (0.3–0.5)

Goal: the new framework fully carries dsh-roost 1.5.2 capabilities, forming a directly replaceable product line (`dsh-edition` Flavor) in plugin form, proving all existing capabilities can be implemented in the new framework; the standalone desktop edition is validated in Phase 4.

Deliverables: `host-dsh` shell, `ui-dsh` panel contributions, `agent-dsh` bridge (DeepSeek Harness), `dsh-edition` Flavor; capability mapping based on the dsh-roost 1.5.2 source and panel route inventory:

| dsh-roost capability area | New framework carrier |
|---|---|
| Conversation and sessions (agent-v1/v2 sessions, rebuild, turn-request) | `agent-companion` / `agent-dsh` and `session-dsh` (one group ↔ one DSH session, same semantics as the original plugin) |
| Reply decision (V2) | `agent-companion` decision sub-capability |
| Personas | `persona` module and `persona-pack` resources |
| Memory and journal (journal-bridge, revisit) | `memory` module and `journal` sub-module |
| Proactive and revisit (autotelic-revisit) | `autotelic` / `proactive` modules |
| Tools and permissions (tool gate, approvals, owner commands) | kernel permission model and `tool` modules |
| Extension host (song-cover etc., ext-bridge, page protocol) | extension modules and panel slots (optional compatibility shim) |
| Panel (overview, persona, memory, journal, extensions, logs, settings) | `ui-web`, `ui-dsh` and `panel` modules |
| Gallery and stickers | `gallery` / `stickers` modules |
| Multi-bot, multi-session, scenario aliases, log prefixes | kernel multi-instance and logging module |
| Schedules, announcements, ledger, levels and roles | `scheduler`, `ledger`, `roles` modules |
| Group administration and plugins (group-admin etc.) | `feature` modules |

- Parity matrix: generated from the dsh-roost 1.5.2 source and panel routes into `docs/parity/dsh-roost.json` (unique id, required flag, original capability, new module, status: equivalent / improved / different / not planned / missing, verification evidence); any required item that is absent, unverified or marked "not planned" blocks replacement; "different" and "not planned" items require explicit acceptance and user-facing impact notes; 1.5.3 regressions (recall recognition, session-rebuild ownership, tool execution checks, per-group dedup) are mandatory test cases, not auto-derived from 1.5.2; old plugin transitional state vs target state defined (who owns reply decision, sessions, timers, delivery), target state verified with the old plugin uninstalled.
- Data migration per §5.6; legacy dsh-roost 1.x becomes feature-frozen LTS.

Exit: parity matrix has no missing items; dsh-roost users switching via the migration tool get equivalent QQ conversation, persona, memory, journal, proactive behaviour, panel and extensions; simulated-AI regression and real-device smoke pass; performance budgets and quality gates green.

### 5.6 Data migration design (v1 → v2 style)

- **Migrator**: `roost migrate --from dsh-roost | qq-bot-roost | aurabot --data <dir> [--dry-run] [--backup] [--verify]`; versioned steps per schema version, scripted and idempotent; backup before execution by default; migration report (migrated, skipped, failed, differences); rollback on failure.
- **Compatibility modules and migration converter**: legacy source and format compatibility is delivered by separate compatibility modules (`compat@1`) and versioned migration steps (§5.14); kernel and official modules keep no legacy-format runtime branches — no legacy key parsing, alias fallback or dual-format reads at runtime.
- **Flow**: discover data directory → check version → dry run mapping and conflicts → backup → transactional migration → verification (counts, sampling, referential integrity) → report; `--verify` runs verification alone.
- **Takeover (with version re-check)**: pause new auto-reply and timer tasks → wait for in-flight replies and writes → final incremental sync → both sides verify the final data version within the sync scope and the takeover direction → original persists stopped state and confirms → target enables; data changed means re-sync, unclear confirmation stays pending, no automatic grab-back; temporary credentials bind takeover direction and data version (as in the existing `memory-link` implementation and tests; skipped tests do not count as passed).
- **Rollback reconciliation**: keep executed-task results and deletion records for verification; after restoring the pre-upgrade snapshot the old program pauses auto-send and verifies first; unknown results go to manual review, never auto-resend; acceptance checks no resent announcements, no duplicate ledger entries, deleted memory absent from model input.
- **Persona isolation**: migration carries persona-isolation flags, legacy memory ownership policy and per-session ownership mapping; only legacy instances with isolation enabled keep partitioned semantics; acceptance uses two members and two personas with distinct markers across switch, compression, rebuild and restore, inspecting final DSH history, summaries and tool results; QQ delivery targets must never be altered.
- **Per-product migration entries**: Desktop 1.0.0 (export tool runnable on DSH 0.2.3-alpha.3, or read-only export / verified intermediate upgrade; verify workspaces, plugin config, MCP credential refs, pairing), Android 0.1.0-alpha.9 (in-app upgrade or backup import; offline pending data, encrypted backup, pairing, re-authorization; no CLI required), DSH plugin (pin host and commit; 1.5.3 fixes mandatory).
- **DSH data export**: DSH sessions and configuration are exported into an intermediate migration format by an export module running inside DSH (`roost migrate-export` on the `host-dsh` side) rather than parsing DSH internal storage.
- **Mapping**: bot config, credentials, owners and group settings → Roost config (schema-driven, secrets in secrets store); personas → `persona-pack` and `persona` config; memory, journal, ledger → `memory`, `journal`, `ledger` (SQLite with schema version); sessions and context → session store (optional keep or discard); extension and plugin config → module config (unknown fields preserved); schedules, announcements → `scheduler`; roles and levels → `roles` / `levels`; gallery, stickers and assets → asset directory with `CREDITS` (license attached).
- **Acceptance**: run migration on a real data copy of each of the three products (dsh-roost, Roost-Desktop, Roost-apk/Android); post-verification functional comparison passes; record duration and failure rate; bilingual migration guide.

### 5.7 Phase 4: desktop software and multiple forms (0.6–0.7)

`host-desktop` (Tauri 2), `ui-desktop`, installers and auto-update for three OSes, `desktop` / `companion` / `creator` Flavors, distribution channels with staged rollout / rollback, `roost build` offline custom builder. Exit: fresh machine install to conversation within 5 minutes; ≥2 channels per desktop OS; rollout/rollback drill passed; desktop, CLI and WebUI behave identically on the same kernel.

### 5.8 Phase 5: mobile and custom builds (0.8–1.0)

`host-android` standalone (APK first, stores later), `host-ios` companion (tunnel, push, remote panel), online Build Service (optional), `mobile-android` / `mobile-ios` Flavors. Exit: Android 24h soak stable; iOS companion chats; custom builds produce signed installers. Mobile runs as a parallel track and does not block core 1.0; the 24h Android test defines device, Doze, network switching, takeover and user-stop expectations.

### 5.9 Phase 6: 1.0 and ecosystem wrap-up

Core Flavors stable (`lite-cli`, `lite-web`, `desktop`, `companion`, `creator`, `dsh-edition`, `server`; mobile Flavors accepted separately), third-party developer program, governance rollout (depending on external contributor scale), WASM isolation tier evaluation, legacy repository archive with LTS notice, security incident drill. Exit: legacy users migrate smoothly; ≥1 external maintainer merges module PRs; one security drill completed.

### 5.10 Two basic conversation paradigms

| Dimension | AstrBot style (`agent-command`) | aurabot style (`agent-companion`) |
|---|---|---|
| Positioning | Command and session assistant | Persona-driven companion |
| Trigger | Command prefix, @mention, keyword, private, group passthrough | Reply decision (whether, when, how many, whom to quote) and proactive |
| Context and session | Per-session (group / private) history and window trimming | One group maps to one session (a DSH session in DSH form); short-term context, long-term memory, journal, mood and purpose |
| Persona | Simple system prompt | Persona definition, scenario overrides, relationship and mood |
| Output | Single or split messages, quoting | Multi-segment direct send, human-like splitting, stickers, quoting, hidden inner thoughts |
| Configuration complexity | Low (URL, key, model, trigger rules) | Medium-high (persona, memory, mood, proactive, group switches) |
| Module dependencies | Kernel, adapter, AI provider, storage | Above plus `persona`, `memory`, `mood`, `autotelic`, `filter`, `stickers` |
| Fit | Quick onboarding, group helper, tooling | AI companion, human-like group chat |
| Implementation | `agent` module (L1-capable) | `agent` module (L2 composition) |
| Coexistence | Selectable per group or session via `services.agent` | Same |

### 5.11 Phase summary

| Phase | Version | Core deliverables | Exit summary |
|---|---|---|---|
| 0 | 0.0 | Three validations (QQ echo, minimal supported-DSH integration, Android core logic / storage / lifecycle); other skeletons staged | Three validations pass with environment, sample and failure conditions recorded; effective gates enforced per stage |
| 1 | 0.1 | AstrBot-style basic conversation loop | QQ conversation works; CLI and WebUI consistent |
| 2 | 0.2 | aurabot-style companion conversation | Reply decision, proactive, memory, persona effective |
| 3 | 0.3–0.5 | dsh-roost replacement line (`dsh-edition`) and data migration | Parity matrix complete; migration verified |
| 4 | 0.6–0.7 | Desktop software, more Flavors, distribution channels, local builder | Install and run; multiple channels per OS |
| 5 | 0.8–1.0 | Android standalone, iOS companion, online builder (optional) | Mobile stable; builder works |
| 6 | 1.0 | Ecosystem and governance wrap-up | Smooth legacy switch; external maintainers |

> Durations are order-of-magnitude estimates and scale with actual effort; phases 0 and 1 stay single-repo with tight scope.

### 5.12 Session model and DSH form adaptation

- **Default session model**: keyed by `platform + botAccount + conversation target (group / channel / private)`; one group maps to one session storing context, persona overrides, memory references, cooldown and busy state. See §5.14 for segmentation policy (channel/thread/member/private scopes); channel isolation is the default.
- **Multi-implementation session service** (§2.15): `session-builtin` for standalone forms (`host-node` / `host-desktop` / `host-android`), SQLite-persisted, with rebuild, context compression, archive and import/export; `session-dsh` for the DSH plugin form (`host-dsh`), delegating sessions to DSH native sessions — **one group maps to one DSH session**, with rebuild and turn-request semantics identical to the original plugin (dsh-roost / aurabot); `agent-dsh` runs conversations directly on DSH sessions.
- **Behavioural consistency**: the `dsh-edition` Flavor behaves like the original plugin in DSH form (same session mapping, reply decision and proactive behaviour); when switched to the standalone desktop form, `session-builtin` takes over and session data can be imported from DSH sessions via `roost migrate`.
- **Configuration**: `services.session` selects the implementation (`session-dsh` auto-enabled when `host-dsh` is present); each bot has its own session space; group switches are decoupled from the session key and survive session rebuilds.
- **Cross-platform identity and unified sessions**: channel-scoped isolation (`platform + botAccount + conversation target`) remains the default; memories are recorded independently per platform identity, and the AI or user may link them after confirming the same person, then unlink at any time; explicit cross-platform principals and the optional unified session are specified in §5.13. Channel sessions remain the foundation of unified sessions, and group / channel sessions are never merged across platforms.

### 5.13 Cross-platform identity and unified sessions (v1.4)

**Goal**: one instance can run as a multi-platform AI hub. Memories from different platforms are **recorded independently per platform identity and not searched across platforms by default**; when reliable evidence confirms that two platform identities are the same person, identity can be bound through explicit proof and memories can be linked by the AI or the user (shared across platforms once linked, and always revocable/splittable). Permission and audit rely only on explicit identity binding; memory links grant no permission; channel sessions, in-group member isolation and least privilege stay intact.

- **Two layers**:
  - **Accountable identity (`identity@1`)**: `PlatformIdentity = (platform, botAccount, senderId)` is the raw fact; a `Principal (principalId)` is formed only by explicit binding (link) of platform identities. **No automatic merging by nickname, avatar, numeric id, speaking style or other heuristics.** Link/unlink requires explicit confirmation by the person or owner (one-time bind code, panel confirmation or external stable-identifier verification) and is audited. A platform identity belongs to at most one principal at a time; conflicts return an error listing candidates instead of merging silently. Permissions, ownership, bans, audit, export/delete use this layer.
  - **Memory-link layer (`person@1` / memory service association)**: memories are recorded per originating platform identity (`origin = {platform, botAccount, senderId, channelId, messageId?}`) and are never copied, migrated or rewritten by a link (append-only, provenance kept). A link is a reversible edge independent of identity binding: personal memory scopes of two platform identities can be linked or unlinked even without identity binding (e.g. same one-time code, explicit user statement verified against known facts, or matching external stable identifiers). Links only affect memory retrieval and sharing scope; they grant no permission.
- **Memory link model (AI-manageable)**:
  - `MemoryLink { id, fromScope, toScope, status: proposed|confirmed|revoked, createdBy: ai|user|owner|system, evidence[], confidence, scopePolicy, createdAt, confirmedAt?, revokedAt? }`; scopes are personal memory scopes (platform identity or bound principal). A link carries a sharing policy: by default only long-term facts/preferences; short-term chats, journals and sensitive categories stay unshared unless enabled per category.
  - **How the AI may learn "it is the same person"**: ① the same one-time code / confirmation flow on both platforms (strongest); ② an explicit user statement consistent with known facts or backed by verifiable evidence; ③ matching external stable identifiers (OIDC `sub`, same email/phone hash, same-platform `alt` stable id); ④ user/owner confirmation in the panel. The AI may create a `confirmed` link directly only when one of ①–④ holds and the user has not objected; inference from nickname, style or timing alone may only create a `proposed` candidate (quarantined, excluded from retrieval) until the user confirms. `memory.autoLink`: `ai-confirm` (default; AI may confirm personal non-sensitive links with notification), `propose-only`, `off`.
  - **AI tools and audit**: `list_memory_links` / `link_memories` / `unlink_memories` (with `evidence`, `scopePolicy`, `linkId`); every create/confirm/revoke/split records actor (`ai`/`user`/`owner`), evidence, timestamp and prior-state snapshot; the AI must not link other people with the owner and must not treat itself as a human subject; ordinary members cannot link others.
  - **Effect**: retrieval searches only the current entry platform identity's personal memory by default; with a `confirmed` link it merges linked scopes per `scopePolicy`, tagging each hit with source platform, evidence and confidence; conflicts are kept side by side for the model to judge, never silently overwritten. Group-public memory is not merged across platforms by personal links.
- **Unlink and split (must be reversible)**:
  - `unlink_memories(linkId)` stops linked retrieval/sharing immediately; both sides' raw memories stay intact with original ownership; pending `proposed` candidates are discarded; a "previously linked" audit record is kept but excluded from prompts and retrieval.
  - A wrong merge can be split/rolled back: raw entries were never merged or rewritten, so revoking the edge and restoring link state from snapshot suffices. Unlink/split may be initiated by the AI (via tool, audited) or user/owner. Unlink does not change identity binding; on identity unlink the policy prompts whether to unlink related memory links (default keeps them unless the user chooses otherwise).
- **Identity and unified sessions**:
  - Channel sessions (§5.12: `platform + botAccount + conversation target`) stay first-class and default. `services.session.unified` is off by default; when enabled it provides a unified session view based on confirmed identity bindings and confirmed memory links (mapping/aggregation layer, not rewriting channel session ids); **group / channel sessions are never merged across platforms**; in-group personal context still follows `bot + group + member` mapped via the principal, preserving §5.12 isolation.
  - Each context entry records origin `(platform, botAccount, channel, senderId)` and turn order; replies go only to the originating entry (**no cross-platform broadcast**); proactive messages, timers and relays must name the target platform account and session explicitly; concurrent entries for one principal serialise per principal/session; if the origin platform is unavailable the turn fails and can be retried, never rerouted silently.
- **Memory ownership and visibility**:
  - Entries are labelled personal (`principalId` or standalone platform identity `scopeId`, keeping `origin`), group-public (`botAccount + channel`) or quarantined/unknown; unbound, unconfirmed or uncertain records participate only in the current channel session and never enter unified context; import/migration keeps source semantics and quarantines uncertain records.
  - Cross-platform retrieval needs a `confirmed` link and a permissive `scopePolicy`; personal sensitive categories stay quarantined by default; group-public facts keep group scope; export/delete works by platform identity or principal and covers link indexes.
- **Permission and security**:
  - Neither identity binding nor memory linking transfers permission: tool calls are re-evaluated per speaking platform identity and execution-time grant (§5.12); blacklists/bans/rate limits may target a platform identity or principal with scope recorded; link/unlink never alters identity binding or permissions.
  - Binding, unbinding, linking, unlinking, sharing-scope changes and cross-platform memory grants are audited and reviewable/revocable in the panel.
- **Interfaces and configuration (multi-implementation, §2.15)**:
  - `@roost/sdk`: `identity@1` (`resolve` / `link` / `unlink` / `listLinks`, `alt` stable-alias recovery) and `person@1` (`listLinks` / `proposeLink` / `confirmLink` / `revokeLink` / `retrieve`); `Message`, session metadata and memory entries gain optional `principalId`, `origin`, `scopeId` (absent ⇒ behaviour identical to channel sessions / single-platform memory, backward compatible).
  - Optional implementations: `identity-registry` (default deterministic binding; semantics follow legacy Aurabot I1/I4: opaque PersonId, `(platform, account, alt)` table, one-time codes, conflict retention/reporting, merge/split with paired backup and rollback); `identity-federated` (automatic via OIDC/Matrix stable ids); `memory-link` (default `person@1`: AI-linkable reversible association with evidence/confidence/validity, unlink never deletes raw memories); `person-graph` (optional temporal memory graph inspired by Graphiti/Honcho: entity resolution, fact validity windows, episode provenance); `identity-none` (channel-only, cross-platform disabled, default privacy profile).
  - Config: `services.identity`, `services.person`, `services.session.unified` (default `false`), `services.session.crossPlatformMemory` (default `false`), `memory.autoLink` (default `ai-confirm`); the command catalogue (`docs/commands.json`) lists `roost identity link|unlink|list`, `roost memory link|unlink|list` and panel actions; `roost audit --tests` requires matching sandbox scenarios.
- **Phasing**:
  - 0.1: disabled; channel sessions and single-platform independent memory only (schema reserves `origin`/`scopeId`).
  - 0.2: per-platform memory with `origin`; `person@1` link model (`proposed/confirmed/revoked`), AI tools and source/confidence tagging; `identity@1` contract and tests first.
  - 0.3–0.6: multi-platform adapters, `identity-federated`, `person-graph` and unified sessions; stabilise before 1.0.
- **Acceptance**:
  - Default: personal memory from platform A is not retrievable from platform B (independent records).
  - AI link: after the same code or an explicit verified statement across A and B, the AI creates a `confirmed` link through its tool; B retrieves A's memory tagged with provenance; inference from nickname/style alone only yields a `proposed` candidate excluded from retrieval.
  - Unlink/split: after `unlink_memories`, nothing is shared; both sides' memories and origins remain intact and auditable; a wrong merge can be split back.
  - Permission and isolation: links/bindings never escalate tool/owner permission; §5.12 acceptance for two group members (device switch, backup restore, import) still holds; group/channel sessions never merge across platforms; replies only go to the origin entry.
- **Failure conditions**: no `confirmed` link without reliable evidence (only `proposed`); unresolved attribution falls back to the current channel session; failed link/unlink/split keeps prior state, is retryable and keeps snapshots; AI tool calls lacking permission or evidence are refused and audited; missing link data falls back to independent per-platform memory without data loss.

### 5.14 Session scopes and segmentation policy (v1.5)

**Goal**: make isolation/sharing between chats (group vs group, group vs private, members within a group, threads/topics, cross-platform private chats, multiple bot accounts) a configurable session-scope policy. The runtime uses a clean new scope model with no legacy compatibility branches; compatibility across platforms, sources and data formats is handled by separate compatibility modules and a migration converter.

- **Segmentation dimensions (all mainstream patterns, composable)**:
  - Container: `per-chat` (default; groups, channels and private chats isolated, groups never merge by default) / `per-thread` (threads, topics and forum threads separate; `threadInherit` = `none|summary|full`, default `none` or `summary`, never full parent history by default) / `per-guild` (aggregate by workspace with optional per-subchannel split) / `linked-channels` (admin links several channels/groups into one scope, off by default).
  - In-group members: `group-shared` (one shared context) / `per-member` (each member has a separate context) / `hybrid` (recommended default: shared group timeline plus private per-member context and memory keyed by `bot + group + member`).
  - Private chat `dmScope`: `per-channel-peer` (default, safe for multiple users) / `per-account-channel-peer` (multiple bot accounts) / `per-peer` (per person; cross-platform only after confirmed identity link/binding) / `main` (all DMs into the owner's main session; single-user only, refused or strongly warned in multi-user instances).
  - Cross-chat per-person sharing (`per-user-cross-chat`): the same person's chats share context or memory only when explicitly enabled; group-public sessions never merge across groups because of a personal link.
  - Memory scope separate from session scope: `memoryScope` = `session` / `member` / `member-platform` / `group` / `global` (`global` owner/single-user only), e.g. shared group conversation with per-member private memory.
  - Precedence follows §2.15 (session override > group config > instance/principal default); `services.session.scope` declares policy, `services.session.*` and `memory.scopeMode` configure separately.
  - Safe defaults: multi-user DMs `per-channel-peer`; groups `per-chat + hybrid`; `main`, `global`, `linked-channels` and `full` thread inheritance require explicit opt-in with warnings.
- **Clean model**:
  - Inbound normalises to `ChatRef { platform, botAccount, container: { kind: dm|group|channel|thread, id, parentId? }, threadId? }` and `ActorRef { platform, botAccount, senderId }` (optionally resolved to `principalId` via `identity@1`).
  - A pure `ScopePolicy` maps `ChatRef`, `ActorRef` and policy to an opaque `scopeId` (new namespace; never parses or reuses legacy `chatId`/`sessionKey` templates); the session store holds only `scopeId → { conversationId, backendRef }`; `memoryScope` is computed separately.
  - Every turn records origin `(platform, botAccount, channel, thread, senderId)`; replies go only to the originating entry/thread; turns serialise per `scopeId`, scopes run in parallel; proactive messages and timers must name a target scope.
  - Lifecycle: `resetByType` (direct / group / thread: `daily` / `idle` / manual / `/new`); `/new` clears only the current scope; `scopeId` is stable while `conversationId` may rotate; policy switches apply only to new scopes or an explicit "new conversation" and never rewrite history; continuing an old topic uses a summary bridge (`summary`), never a default full-history fork.
- **DSH form adaptation (`session-dsh`)**:
  - `session-dsh` consumes `scopeId` as the session backend (`scopeId → DSH session`, opaque ids, new format); DSH owns context compression, rebuild and turn-request while Roost owns scope resolution and memory attribution.
  - The `dsh-edition` default policy matches dsh-roost's user-visible behaviour (isolation for groups, channels, channel DMs and private chats; per-persona/per-sender switching); the migration converter generates the new `scopeId` mapping once and the runtime never parses legacy keys. Optional `hybrid` keeps one DSH session per group with a member-private memory layer; `per-member` separate group sessions, `dmScope per-peer` cross-platform private sharing, `linked-channels` etc. map to separate or shared DSH sessions only when explicitly enabled.
  - Switching scope policy never forks or rewrites existing DSH session history; old DSH sessions remain read-only until the user confirms cleanup.
- **No runtime compatibility for legacy formats**:
  - Kernel and official modules contain no legacy `sessionKey`/`chatId` parsing, alias fallbacks, dual-format reads or implicit startup migration; legacy keys exist only as migration input and migration metadata (`legacyKey → scopeId` map for audit/rollback) and never enter the runtime model.
  - dsh-roost compatibility is guaranteed by behavioural regression cases (session mapping rules, per-persona switching, per-speaker authorisation, memory ownership, session rebuild and turn-request), not by legacy storage formats.
- **Migration converter**:
  - `roost migrate <source> --from <export/data dir> [--dry-run] [--apply] [--verify]`: offline, reads source read-only, versioned steps per source and format, resumable, idempotent, snapshot before apply, rollback on failure; `--dry-run` prints mapping, conflicts and quarantined items; report includes converted, skipped, quarantined, failed counts and a `legacyKey → scopeId` map file.
  - Converts: legacy session keys → `ChatRef` + policy → new `scopeId`; legacy identities/accounts/aliases → platform identities `(platform, botAccount, senderId)` plus determinable stable aliases (`alt`); uncertain records are quarantined rather than guessed; personas, `overrides`, per-person config and legacy memories become new config and memories carrying `origin`; DSH sessions are imported into the new session backend through the DSH export interface (new DSH sessions if staying on DSH, `session-builtin` if moving standalone); old data stays read-only during a fallback window.
- **Multi-platform, multi-source and multi-format compatibility (via separate modules)**:
  - Compatibility ships as independently installable compatibility modules and migration-step plugins; the core contains no source-specific cases. Compatibility modules declare `compat@1` metadata (source product, data format version, applicable platforms, migration steps, read-only export and verification interfaces) and can be versioned, tested, authorised and unloaded independently.
  - Coverage: platform protocols (`adapter-*`, including QQ official, Satori and other adapters); legacy product data (`compat-dsh-roost`, `compat-qq-bot-roost`, `compat-aurabot`, `compat-roost-desktop`, `compat-roost-android`, etc.); import/export formats (`import-*`/`export-*` for sessions, memory, config and ledger); third parties may provide compatibility modules through the same interface.
  - Format commitment: migration intermediate format and import/export schemas are versioned, reads are forward-compatible, upgrades chain migration steps; unsupported or lossy fields are reported and quarantined rather than silently dropped; compatibility layers never leak legacy field semantics into the kernel model.
  - Multi-source compatibility matrix: each product/format has at least one migration case and one behavioural comparison case; installing or removing a compatibility module never changes kernel or official module behaviour.
- **Phasing**:
  - 0.1: `per-chat` groups/DMs + `session-builtin` + `dmScope per-channel-peer`; policy fields and the `scopeId` model finalised once.
  - 0.2: `per-member`/`hybrid`, memory scopes, `resetByType`, summary bridge; `compat@1` interface and migrator skeleton.
  - 0.3–0.5: full `session-dsh` policy mapping, `compat-dsh-roost` migration converter, dsh-roost 1.5.2/1.5.3 behavioural comparison cases.
  - 0.6–1.0: desktop/mobile forms; compatibility modules for legacy data (qq-bot-roost, aurabot, Roost-Desktop, Roost-apk, etc.) and import/export formats; stabilise `scopeId`, migration and `compat@1` interfaces before 1.0.
- **Acceptance**:
  - Mode samples: groups A and B never mix; two group members under `group-shared`/`per-member`/`hybrid` behave per policy, and under `hybrid` group-public facts are visible while private markers never leak; multi-user DMs never leak; `dmScope per-peer` shares cross-platform DMs only after identity confirmation; thread inheritance `none`/`summary`/`full` behaves correctly; `linked-channels` is off by default; `main` is refused or strongly warned in multi-user instances.
  - Session/memory decoupling: shared group conversation with private per-member memory; unlinking/unbinding stops sharing; §5.12 isolation acceptance still holds.
  - Migration: dsh-roost sample data passes behavioural comparison after migration; legacy keys exist only in migration metadata and runtime code contains no legacy key parsing; failures roll back without altering the target.
  - Compatibility modules: installing/removing `compat-*` leaves core behaviour unchanged; multi-source and multi-format each have a migration and verification case.
- **Failure conditions**: unparseable legacy data goes to the quarantine list instead of being guessed; failed verification leaves the target untouched; failed policy switches keep the old scope and history; `scopeId` conflicts or missing policy raise errors listing candidates instead of silently falling back to a global session; without the relevant compatibility module, legacy-source data is read-only and cannot be written.

## 6. Governance

Repos: currently a single repository `roost-qq/roost` with all packages under `packages/*` and the kernel package named `@roost/kernel`; a split into multiple repos (`roost-modules`, `roost-mobile`, `roost-distros`, `roost-site`) is a long-term target state, governed by directory boundaries until then. Versioning: core 0.x may break with migration notes; kernel API version is independent of product version (all modules currently declare `engines.kernel: "^0.1.0"`); modules declare their compatible kernel range via `engines.kernel` and manifest schema version `api: 1`; after 1.0 contracts evolve per `service@major`. License: MPL-2.0 for core, official modules and SDK; legacy repos remain AGPL-3.0-only; third-party modules choose their own license (proprietary allowed, marked `non-oss`).

**Gates** (blocking per effective stage; items not yet implemented are marked planned-target in §2.21): `must` — L1 zero-dependency, manifest schema, type check, unit/contract tests, scenario tests and composition matrix sampling, `roost audit --tests`, `check:gen`, license audit, `roost api-check`, file size, `check:module-size` (module size budgets), pack manifest schema, bilingual docs pairing, `check:docs` (front-matter, links/anchors, banned traces, version/terminology and badges, index consistency; Mermaid and `related` cross-checks are target state), CodeScene change-set with no CodeHealth degradation, Codecov patch ≥ 85% with non-decreasing project coverage, regression test and postmortem entry for defect fixes (`roost audit --postmortem`). `should` (warn; blocking with `--strict`): benchmarks, nightly full run, compatibility matrix, full i18n keys, `roost deps autoremove` orphan cleanup drill (`--dry-run` report). 0.x enforces only `must`.

**Small-team mode (0.x default)**: maintainers + contributors; one-page design note instead of formal RFC; two quality tiers (`official`, `community`); manual review of new modules + automated scan for updates; `must` gates only; snapshot daily + stable on demand (≈2–4 weeks); Discussions + docs site + contributors list; `SECURITY.md` private reporting. Full governance (roles ladder, RFC with 7-day discussion, four quality tiers, public review queue, 6-week release train, LTS 12 months, community forum/meetups, CVE workflow) is reserved with fields and interfaces in place, enabled once external contributors join or at 1.0. Details in the Chinese edition §6.

## 7. Risks and mitigations

Scope explosion → single kernel, thin shells, Flavors, mobile last. Contract churn → freeze v0 in P0, dogfood with real modules, 1.0-rc freeze. L1 dependency creep → CI gate and ADR requirement (`node:*` imports follow the L1 allowlist: `host-node` and `cli` unrestricted, `depot` only `node:crypto`, `ui-cli` only `node:fs`/`node:path`, `ui-web` only `node:http`/`node:fs`/`node:path`/`node:url`/`node:os`). Node version floor → hard floor at 24 (LTS), startup check and readable error; versions below 24 unsupported (legacy JSON fallback does not apply to the new line). Ecosystem openness vs security → three tiers, fine-grained permissions, signing, review, instant revocation. Performance regressions → benchmark budgets, offload heavy work, per-module memory budgets. Compatibility matrix cost → latest three minors only, automated. Out-of-the-box cost → prebuilt shells, runtime dependency install, separated directories, no package-size cap. Mobile runtime uncertainty → `host-android` PoC first, minimal Host API. Store compliance → direct distribution first, store builds with built-ins only. Dual-line burden → legacy line feature-frozen, powers new line via `agent-dsh`. Technical debt recurrence → codified CI rules. Upstream license changes → pinned commits, manual review. Attribution gaps → automated notices and audit gates. License boundary → license × isolation matrix, warnings for GPL/AGPL, source links. MPL circumvention → trademark, signed official market, official distributions, `sourceUrl` audit. Channel drift → one release Action, automated manifest verification. Bilingual drift → docs pairing gate, glossary, PR checklist. Contribution quality → contract tests, review, 48h response (general PRs; security reports follow §6.3: 24h confirmation, 72h initial assessment), mentored first issues. Solo bandwidth → single repo, vertical `lite-cli` slice first. DSH API or bundled runtime changes → pin DSH version, contract tests and compatibility layer, verify bundled Node ≥ 24. `node:sqlite` experimental API changes → storage abstraction with optional `better-sqlite3` backend. Secret or user data leakage → system keychain, log redaction, telemetry off by default, encrypted exports and backups, least privilege and audit.

## 8. Open items

| ID | Item | Recommended option | Decide by |
|---|---|---|---|
| T-01 | Desktop shell | Tauri 2 | P0 |
| T-02 | Kernel container | In-house thin container | P0 |
| T-03 | Third-party module isolation policy | 0.x loads trusted code only; untrusted plugins from 1.x require OS-level isolation; worker is crash/resource isolation, not a security boundary | P0 |
| T-04 | Mobile positioning | Android standalone; iOS companion + foreground experiment | P0 |
| T-05 | Legacy line | Feature-frozen LTS | P0 |
| T-06 | Contract baseline | Generalize aurabot API 3 module model | P0 |
| T-07 | Documentation license | CC-BY-SA-4.0 | P1 |
| T-08 | First P0 validation | `host-android` runtime feasibility | P0 |
| T-09 | Depot npm resolver | In-house resolver (L1 zero-dependency) | P1 |
| T-10 | WASM isolation tier | Evaluate in v2 | P4 |
| T-11 | Bilingual doc layout | Paired files `foo.md` + `foo.en.md` | P0 |
| T-12 | Contributor agreement | DCO (lightweight; CLA if future relicensing flexibility is needed) | P1 |
| T-13 | Generated artifact commits | Action auto-commits to PR branch with annotation | P0 |
| T-14 | Translation automation | Machine draft PR + maintainer review | P1 |
| T-15 | Release cadence | 6-week minor; LTS every 4 minors, 12 months | P2 |
| T-16 | Community feed trust | Untrusted by default; explicit `roost trust` | P2 |
| T-17 | Module quality tiers | Four tiers (0.x uses two) | P2 |
| T-18 | Reuse priority | wrap → adopt → fork → rewrite | P0 |
| T-19 | GPL-3.0-or-later code in L2 official modules | Disallowed by default; process boundary only | P1 |
| T-20 | Distribution channel priority | GitHub Releases, winget, scoop, brew tap, apt, rpm, Docker first; Flatpak, Snap later | P3 |
| T-21 | Docs site | VitePress | P1 |
| T-22 | Public review records | Internal in 0.x; public page after 1.0 | P4 |
| T-23 | Frontend baseline | React + TypeScript + Vite + TanStack Query (token-first) | P1 |

> In 0.x, open items follow the recommended option by default and do not block P0; fields and interfaces are reserved so later changes do not affect existing modules.

## 9. Decided items

| ID | Item | Decision |
|---|---|---|
| D-01 | Product name | Roost; repository prefix `roost-*` |
| D-02 | Hard requirements | Highly customizable, maintainable, open ecosystem, strong compatibility, optimized, AI-friendly, bilingual, contributor-friendly, automated, extensible with headroom (ten in total) |
| D-03 | Main license | MPL-2.0 for new-line core, official modules and SDK; legacy line stays AGPL-3.0-only |
| D-04 | Module licensing | Per-module choice including proprietary; proprietary modules may list, marked `non-oss`, require explicit trust |
| D-05 | Core language and runtime | TypeScript (strict) on Node ≥ 24 (LTS); Rust / WASM / process for hotspots |
| D-06 | Operating mode | Small-team streamlined mode in 0.x; full governance reserved and enabled when conditions are met |
| D-07 | Documentation standard | All project documents formal and written in a formal register, free of conversational traces |
| D-08 | Quality tooling | CodeScene (code health and change-set gates) and Codecov (coverage and PR checks) control core code quality |
| D-09 | Implementation route | Complete basic functions and two basic conversation paradigms (AstrBot style, aurabot style) first; then use the dsh-roost replacement line to verify framework capacity; variations and extensions follow |
| D-10 | Test system | Layered testing (unit, contract, scenario catalogue, composition matrix and interaction, property, fault injection, differential replay, model evaluation, UI, performance, mutation); feature completion requires scenario and interaction tests; composition conflicts visible |
| D-11 | Problem closed loop and self-iteration | All problems follow symptom, root cause, generalization, mechanism fix, codified prevention, verification, measurement; rule library co-sourced with gates, recurrence detection, monthly health report, AI four-piece contributions, per-release retrospective |
| D-12 | Privacy and data governance | Data minimization and retention, user export/delete, log redaction, telemetry off by default, system keychain for secrets, third-party and model boundaries, bilingual compliance documents |
| D-13 | Marketplace and MCP | Marketplace as a module (`market`: multi-source feeds, install/update/rollback, publish) and MCP management service as a module (`mcp-server`: tool tiers and policy, stdio first, audit); neither is built into the kernel |
| D-14 | Review revision (v1.1) | Per-product acceptance for three legacy products; 0.x runs trusted code only; MCP defaults to redacted status/version/module list; TS validated via emitted JS artifacts; Depot resolves by consumer constraints and dedupes by identical content; group routing, personal context and operation permissions separated; cross-device takeover and migration failure rules |
| D-15 | Module granularity and packs (v1.3) | Three-level size budgets (file 300 / kernel core 400 / hard cap 800; function 50 lines and complexity caps; module total lines and export budgets) with `check:module-size`; feature packs as pure manifests referencing published modules and ranges only (no embedded code), orthogonal to Flavors; Depot distinguishes explicit installs from dependencies and adds `why` / `autoremove` / `pin` / `cleanup`; multi-instance services with scoped overrides; manifest adds `budget` / `quality` / `configFlow` / `connectivity` |
| D-16 | Cross-platform identity and unified sessions (v1.4) | Two layers: accountable identity (`identity@1`; platform identities bound to `principalId` only by explicit proof, no nickname/avatar/numeric-id/style auto-merge; permission and audit use only this layer) and memory linking (`person@1`; memories recorded independently per platform with `origin`; AI or user may create a `confirmed` link after reliable evidence such as same code, verified explicit statement, external stable identifier or panel confirmation, otherwise only a quarantined `proposed` candidate; `unlink` stops sharing immediately, raw memories stay intact, wrong merges can be split/rolled back); group/channel sessions never merge across platforms and unified sessions are off by default; replies go only to the origin entry and proactive messages must name a target; links/bindings never transfer permission; 0.1 disabled, 0.2 adds `person@1` and AI tools, 0.3–0.6 add multi-platform/federated/temporal-graph implementations |
| D-17 | Session scopes and compatibility modules (v1.5) | Configurable session-scope policy: container (`per-chat` default / `per-thread` / `per-guild` / `linked-channels`), in-group members (`group-shared` / `per-member` / `hybrid` recommended default), private `dmScope` (`per-channel-peer` default / `per-account-channel-peer` / `per-peer` / `main` single-user only) and separate memory scopes; opaque `scopeId` in a new namespace reusing no legacy `chatId`/`sessionKey`, safe defaults preventing multi-user leaks; DSH form consumes `scopeId` via `session-dsh` with `dsh-edition` defaults matching user-visible behaviour; no legacy-format runtime branches, legacy data moved by offline `roost migrate` (dry-run/idempotent/snapshot/rollback/report) with behavioural regression cases; multi-platform, multi-source and multi-format compatibility via separate `compat@1`/`adapter-*`/`import-*`/`export-*` modules, no source-specific cases in the core |
| D-18 | Positioning upgrade and input/output extension surface (v1.6) | Reposition Roost as a modular, multi-platform, multimodal agent runtime (chat is one scenario, not the limit); a platform-neutral input/output extension surface — multimodal inputs (voice/image/files/sensors/events) normalized via Input Envelope, output sinks (text/speech/image/actions/devices/webhooks) delivered via structured Output Intent / Output Sink — with capability negotiation and fallback points, reserving contracts for future platforms/modalities/sinks (evolution headroom) without pre-building features; prompts and configuration visible and adjustable, with a minimal-effective-prompt and source-context convention; 0.1 validates the kernel path vertically through the chat loop, later directions plug in through the extension surfaces |
