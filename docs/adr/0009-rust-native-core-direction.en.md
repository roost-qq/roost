---
id: ADR-0009-EN
title: ADR-0009 Native multi-platform core (Rust) migration direction and TS phase wrap-up
lang: en
type: adr
status: active
updated: 2027-01-02
tags: [adr, architecture, rust, native, migration, runtime]
summary: Decides that Roost adopts a Rust native single-binary core as its long-term implementation while TypeScript is kept only for the WebUI front end, the dshroost bridge plugin and transitional/reference assets; freezes the 050–058 TS feature line and gates migration behind a time-boxed spike and staged parity checks, using existing tests, scenarios and conventions as language-neutral acceptance specs.
related: [ADR-0009, ADR-0008-EN, ADR-0007-EN, CONV-RUNTIME-EN, CONV-OBSERVABILITY-EN]
translationOf: ADR-0009
---

# ADR-0009 Native multi-platform core (Rust) migration direction and TS phase wrap-up

## Context

Roost currently implements its kernel, runtime, storage, adapters and agent pipeline in TypeScript, keeping "zero npm runtime dependencies, Node built-ins/Web standards only". This creates three structural limits:

1. **Runtime dependency**: the core still requires Node ≥ 24 (Android host uses QuickJS-ng, the DSH host uses its own Node, and the zero-install artifact still requires Node). It is not a truly runtime-free native program.
2. **Host coupling**: using a DSH plugin as the only assembly form couples the product lifecycle to that host, while DSH is only one of several platform hosts.
3. **Migration window**: the project is at 0.x with no real users or online compatibility burden; later stages (SDK contract split, turn scope, intents/receipts, tools/media/downloads) are not yet implemented in TS, and waiting makes migration more expensive.

The TS phase has accumulated substantial language-neutral semantic assets: kernel two-phase publication and generations (ADR-0008), attachment reference lifecycle, message archive and FTS degradation, file references and privacy tokens, QQ message/Markdown/face rules, redaction and bounded cancellation conventions, 1,346 tests and 13 scenarios.

## Decision

1. **The long-term core is a Rust native single binary**: kernel, runtime assembly, storage/archive/file references, agent pipeline, platform adapters and protocol implementations are implemented in Rust; target platforms are Windows/Linux/macOS first (Android evaluated as a separate phase); the runtime does not depend on Node/JS engines.
2. **Meaning of "zero dependency"**: a self-contained executable with no external runtime or package-manager dependency; pinned, license-auditable third-party crates (async runtime, TLS/HTTP, embedded SQLite/FTS5, JSON, image validation, etc.) are allowed with a maintained dependency inventory and audit gates.
3. **TS retention boundary**: the WebUI front end (browser TS/HTML/CSS), the `dshroost` bridge plugin (TS on the DSH host side), type generation and transitional test/tooling scripts remain TypeScript; **no new TS feature modules are added**, and the former TS 050–058 feature line is frozen until those semantics are re-planned for Rust.
4. **Host and bridge topology**: the Roost native core runs as an independent process/executable; `dshroost` is only a DSH adapter bridge over local IPC (JSON-RPC 2.0 with version handshake, request/response plus streaming events, cancellation, redacted error summaries, reconnect/idempotency and local authentication). DSH is not the core's only host.
5. **Module and extension model (0.x)**: trusted code uses compiled-in modules with explicit registration/feature flags; dynamic third-party plugins are deferred to a separate ADR (independent-process JSON-RPC first, WASM Component Model second); `cdylib` plugins are not used; hot swap/HMR is not implemented (see the evolution triggers in ADR-0008).
6. **Staged migration and gates**:
   - **Phase 0 (direction and freeze)**: this ADR takes effect; the TS feature line is frozen; existing TS code stays as reference implementation and behavioral spec (not deleted early); only critical fixes and bridge maintenance continue.
   - **Phase 1 (spike, Go/No-Go)**: a time-boxed minimal vertical slice (kernel two-phase subset, embedded SQLite + FTS5 with minimal session/messages, local echo CLI, dshroost JSON-RPC prototype, Windows/Linux builds, measured binary size/startup/memory, dependency and license inventory). The measured result decides Go; otherwise the TS line is retained or replaced by a targeted hot-path Rust approach.
   - **Phase 2+ (core foundation → integrations and agent → front end/bridge/platforms → cutover)**: per-phase migration with parity checks against existing tests, scenarios and conventions (security, privacy, cancellation and negative boundaries first), preserving rollback; the TS reference implementation stays until cutover completes.
7. **Acceptance specification**: existing 1,346 tests, 13 scenarios, ADRs, rules (R-006–R-009, etc.) and convention documents (`docs/conventions/runtime-lifecycle{,.en}.md`, `docs/conventions/observability-errors{,.en}.md`, `docs/conventions/boundaries{,.en}.md`) are the language-neutral behavioral spec; the K1 two-phase visibility semantics and ADR-0008 deliverable serve as the Rust kernel reference.

## Consequences

- **Positive**: removes the Node runtime dependency, enables single-binary cross-platform distribution, makes performance/memory/startup controllable, decouples host and core (dshroost can be reused by other hosts), and preserves existing semantic and test assets as migration guardrails.
- **Costs and risks**: dual-stack transition (Rust gates/CI/tests in parallel with the TS reference); roughly 28k lines of TS source and 33k lines of test semantics must be matched module by module; plugin ecosystem and existing TS module packages need re-planning; Android needs native bindings (e.g., UniFFI/Kotlin); dependency license and supply-chain audits must be established.
- **Mitigations**: time-boxed spike with Go/No-Go; staged parity checks with rollback; compiled-in trusted modules first, dynamic plugins and hot swap deferred; residual registers and retrospective improvements retained per phase.

## Related decisions and follow-ups

- Follows [ADR-0008](0008-kernel-service-lifecycle.md) for kernel lifecycle and evolution boundaries, and [ADR-0007](0007-io-abstraction.md) for I/O abstraction direction (its minimal intents/receipts semantics will be re-planned for Rust).
- Follow-up ADRs: Rust technology stack and dependency inventory (finalized by the spike), module/dynamic plugin model, Android binding approach, WebUI/CLI interface and packaging, migration cutover and TS archival strategy.
- This ADR fixes direction and phase gates only; concrete crates and module boundaries follow the Phase 1 spike report and later ADRs.
