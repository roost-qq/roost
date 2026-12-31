---
id: PKG-HOST-DSH-EN
title: "@roost/host-dsh DSH host shell plugin"
lang: en
type: readme
status: active
updated: 2026-12-31
tags: [host, dsh, shell]
summary: Runs the same @roost/kernel as a DeepSeek Harness (DSH) plugin, mounts a minimal probe module and writes activation evidence.
related: [PKG-HOST-DSH]
---

# @roost/host-dsh

## Purpose

`@roost/host-dsh` is the Roost DSH host shell (`kind: shell`, `platforms: ["dsh"]`). It loads as a DSH 0.4.0-rc.2 Cordis plugin, creates the same `@roost/kernel` inside the DSH process, provides the `host@1` service through `@roost/host-node`'s `createNodeHostRuntime` and keeps its runtime handle so all database connections can be released, mounts the minimal `host-dsh-probe` module, performs one event round trip and writes activation evidence into an isolated data directory.

The package depends only on `@roost/*` workspace packages, introduces no third-party dependencies and does not import `node:*` directly.

## DSH host environment

| Item | Value |
|---|---|
| DSH desktop version | `0.4.0-rc.2` (`desktopVersion` in `runtime.json`) |
| Bundled Node | `24.22.3` (Electron `44.11.5`, launched with `ELECTRON_RUN_AS_NODE=1`) |
| Bundled pnpm | `11.28.5` |
| Engine constraint | `node >= 24` |

## Plugin entry

- `name`: `roost-host`
- `inject`: `[]` (no DSH service dependency, so activation cannot fail on missing optional services)
- `apply(ctx, options?)`: async plugin body; creates the kernel, mounts the probe, performs the event round trip, writes evidence and prints the `HOST-DSH-READY` log, then returns an async disposer (DSH Cordis collects the `apply` return value as a lifecycle disposer; `ctx.effect` is registered as well).
- `cordis.patch.yml`: one `insert` entry with `id: roost-host` and `name: '@roost/host-dsh'`.
- `package.json`: `dsh.bundle.patch: "./cordis.patch.yml"`, `main: "./dist/index.js"`.

## Installing into a DSH profile

1. Build the workspace: `pnpm build`.
2. Add the package to the target profile's dependencies and bundle list:

```json
{
  "dependencies": {
    "@roost/host-dsh": "link:C:/Users/q9079/WorkBuddy AI/workbody.work/roost-012/packages/host-dsh"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "@roost/host-dsh"]
    }
  }
}
```

3. Point the profile's `node_modules/@roost/host-dsh` at this package (`pnpm install` creates the link; an isolated environment may use a junction to `packages/host-dsh`).
4. Confirm the composed tree contains `id: roost-host` with `dsh --profile <name> --dump-config`.

## Isolated DSH_HOME validation

Validation must never write to the user's real `~/.dsh`. Copy the headless template into a temporary directory as an isolated `DSH_HOME` and set `ROOST_DATA_DIR` explicitly:

```powershell
$H = "C:\Users\q9079\AppData\Local\Temp\roost-dsh-home-012"
$env:DSH_HOME = $H
$env:ROOST_DATA_DIR = "$H\roost-data-demo"
& "C:\Users\q9079\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" `
  --profile roost-demo --dump-config
& "C:\Users\q9079\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" `
  --profile roost-demo
```

Observed output for the minimal profile (`bundles: ["@roost/host-dsh"]`, exit code 0):

```text
HOST-DSH-READY plugin=@roost/host-dsh node=v24.22.3 platform=win32/x64 fibers=host-dsh-probe:ACTIVE roundTrip=ok evidence=C:\Users\q9079\AppData\Local\Temp\roost-dsh-home-012\roost-data-demo/evidence.json
```

Booting the headless template (`--profile headless ping`) also activates the plugin and writes evidence plus the log line above; it then exits with code 1 and `MISSING_CREDENTIAL` because no model credentials are supplied (validation never calls a real model or uses real credentials).

## Data directory and evidence

| Environment variable | Default | Description |
|---|---|---|
| `ROOST_DATA_DIR` | `%TEMP%/roost-host-dsh` (from `TEMP`/`TMPDIR`/`TMP`) | Host API data directory; never writes to `~/.dsh` |
| `ROOST_HOST_DSH_EVIDENCE` | `evidence.json` | Evidence file name or path inside the data directory; absolute paths outside it are rejected by `host-node` |

Evidence JSON fields:

| Field | Description |
|---|---|
| `schema` | Fixed `roost.host-dsh.evidence@1` |
| `plugin` / `pluginName` | `@roost/host-dsh` / `roost-host` |
| `timestamp` / `pid` | ISO timestamp and process id |
| `node` / `execPath` / `platform` / `arch` | Runtime proof (DSH bundled Node version and executable path) |
| `runtime` | `node` / `v8` / `electron` versions |
| `dataDir` / `evidenceTarget` / `evidencePath` | Isolated data directory and evidence location |
| `kernel` | Activation state and fiber snapshots (name, state) |
| `eventRoundTrip` | `probe.ping` → `probe.pong` round-trip result and token |
| `probe` | Probe service name, timer state and received event count |

## Probe module and cleanup

`host-dsh-probe` injects `host@1`, provides `host-dsh.probe@1`, listens for `probe.ping` and replies with `probe.pong`, and registers a timer side effect through `ctx.effect`. The disposer first runs `await kernel.dispose()` to release fibers, services, listeners and the timer, then calls the `host-node` runtime's `closeAll()` to close every connection opened through `host.sql` (including connections opened directly by probes or modules); repeated calls are idempotent and do not throw. Startup failure paths run the same cleanup.

If registering `ctx.effect` throws or returns a rejected promise, `apply` immediately releases the kernel, runtime handles and probe timer, clears the attached context handle, and rethrows the original error.

## Known limitations and failure conditions

- DSH 0.4.0-rc.2 Cordis collects the `apply` return value as an effect/disposer; this package also registers `ctx.effect`, and both invoke the idempotent disposer.
- A full headless conversation requires model credentials; validation supplies none, so headless boot exits with `MISSING_CREDENTIAL` after plugin activation, which is an expected failure condition.
- A direct DSH process exit does not necessarily run Cordis unload; reversible cleanup is covered by in-process unit tests, while real DSH validation covers plugin loading and activation.
- Evidence can only be written inside `ROOST_DATA_DIR` (`@roost/host-node` path confinement); out-of-bounds paths fail with `failed to write evidence` and roll back the created kernel.
