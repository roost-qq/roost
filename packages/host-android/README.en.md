---
id: HOST-ANDROID-README-EN
title: host-android minimal Android shell
lang: en
type: package-readme
status: draft
updated: 2027-01-01
summary: Runs the same @roost/kernel in QuickJS-ng and verifies service injection, event roundtrip, reversible cleanup, storage persistence and lifecycle.
tags: [host, android, shell, verification]
related: [HOST-ANDROID-README]
translationOf: HOST-ANDROID-README
---

# host-android minimal Android shell

## Purpose

This package is the minimal implementation of phase-0 verification item `T-08` (`host-android` runtime feasibility). A minimal Kotlin Android shell embeds QuickJS-ng (via `io.github.dokar3:quickjs-kt:1.1.4`) and evaluates the compiled TypeScript output of `@roost/kernel` (`packages/kernel/dist/index.js`), verifying that the same core logic runs on a mobile engine together with storage persistence and lifecycle management.

## Structure

- `scripts/prepare-kernel.mjs`: zero-dependency Node script. It rebuilds `packages/kernel` with the repository's local `tsc`, strips ESM `export` syntax from `dist/index.js`, wraps the code in a single classic script that assigns `globalThis.RoostKernel`, and writes `android/app/src/main/assets/roost/kernel.bundle.js` (generated, not committed). Kernel logic is neither copied nor rewritten.
- `android/app/src/main/assets/roost/shell.js`: bootstrap evaluated inside QuickJS. It turns the `__roost_*` native bridge functions registered by Kotlin into the Host API and a versioned storage service, validates nested state JSON (invalid values are treated as corrupt and reset to defaults without blocking startup), mounts the minimal module `roost.minimal`, and exposes `RoostShell.start/ping/stop`.
- `android/app/src/main/kotlin/io/github/roostqq/hostandroid/`:
  - `HostBridge.kt`: minimal Host API (file access confined to the data directory, `now`, `uuid`, `sha256`); file writes use a unique temp file + `fsync` + atomic rename and clean up the temp file on failure; pure JVM so JVM tests and Android share it.
  - `StateStore.kt`: versioned JSON key/value store (`state.json`, format version 1) with temp-file + `fsync` + atomic rename and a `.bak` copy; reads distinguish missing, loaded, corrupt, I/O error and future-version states, only corrupt state takes the backup-recovery path and the other states stay read-only to preserve the original file (see below).
  - `KernelEngine.kt` / `QuickJsKernelEngine.kt`: QuickJS-ng engine wrapper; registers the bridge, evaluates the kernel bundle and bootstrap, drives `RoostShell`, and closes the runtime on failure.
  - `HostLifecycle.kt`: lifecycle controller; `start()` opens storage, creates the engine and mounts the module; `stop()` disposes the kernel context, closes the engine, flushes and closes storage; `dispose()` finalizes the instance. All are idempotent, and failures clean up half-initialized resources before rethrowing.
  - `HostAndroidApp.kt` / `MainActivity.kt`: minimal Android wiring; `Activity.onCreate` starts and `onDestroy` stops, with Ping/Stop buttons.
- `android/`: Gradle project (AGP 9.4.0, Kotlin 2.4.21, Gradle 9.6.0, `minSdk 29`, `compileSdk/targetSdk 36`).

## Environment versions

| Component | Version |
|---|---|
| JDK | OpenJDK 21.0.13.1 LTS |
| Gradle | 9.6.0 (wrapper) |
| Android Gradle Plugin | 9.4.0 |
| Kotlin | 2.4.21 |
| quickjs-kt | 1.1.4 (`quickjs-kt-jvm:1.1.4` for JVM unit tests) |
| Android SDK | `platforms;android-36`, `build-tools;36.0.0`/`37.0.0`, `platform-tools` |
| Emulator | MuMu (Android 15 / API 35, x86_64) |

## Build and test

```powershell
# 1) Generate the wrapped kernel asset (also builds @roost/kernel)
pnpm --filter @roost/host-android build

# 2) Prepare a local SDK root (without modifying the system-wide Android SDK)
#    sdkmanager.bat --sdk_root=%TEMP%\roost-android-sdk "platforms;android-36" "build-tools;36.0.0" "platform-tools"
#    echo y | sdkmanager.bat --sdk_root=%TEMP%\roost-android-sdk --licenses

# 3) Run JVM unit tests and build the APK
$env:JAVA_HOME = 'C:\Program Files\Android\openjdk\jdk-21.0.13.1'
$env:ANDROID_HOME = "$env:TEMP\roost-android-sdk"
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:GRADLE_USER_HOME = "$env:TEMP\roost-android-work\gradle-home"
$env:GRADLE_OPTS = '-Xmx1024m -Dfile.encoding=UTF-8'
cd packages/host-android/android
.\gradlew.bat testDebugUnitTest --no-daemon --console=plain
.\gradlew.bat assembleDebug --no-daemon --console=plain
```

APK output: `packages/host-android/android/app/build/outputs/apk/debug/app-debug.apk` (not committed).

## State semantics and file probe

`StateStore` read results (`LoadResult` / `statusJson`) carry `status`, `degraded`, `readOnly`, `reason` and `backupPath`:

| Status | Trigger | Handling | Writes |
|---|---|---|---|
| `MISSING` | Neither primary nor backup exists (or backup is corrupt) | Start with empty state | Allowed |
| `LOADED` | Version 1 with valid outer and nested structure | Load entries | Allowed |
| `RECOVERED_FROM_BACKUP` | Primary missing or corrupt (already backed up) and `.bak` valid | Load backup entries | Allowed |
| `CORRUPT` | JSON syntax error, non-object root, missing/lower version, non-object `entries` or non-string values, invalid nested JSON, wrong field types, empty/truncated/oversized file | Back up original to a unique `state.json.corrupt-<epochMillis>[-n]`, then fall back to `.bak` or defaults; if backup fails keep the original and switch to read-only | Only when backup succeeded and backup is neither future-version nor I/O error |
| `IO_ERROR` | Read failure (permissions/disk/directory placeholder/oversized) | No backup, no overwrite; original preserved | Rejected (`IllegalStateException`, read-only) |
| `FUTURE_VERSION` | Version greater than 1 (primary or backup) | No backup, no recovery, no downgrade overwrite; original preserved | Rejected (`IllegalStateException`, read-only) |

- Nested validation: every entry value must be strict JSON; `boots` is a non-negative integer, `lastBoot` is `{at: non-negative number, uuid: non-empty string, bootCount: non-negative integer}`, `lastStop` is `{at: non-negative number, bootCount: non-negative integer}`, and unknown keys may hold any valid JSON. `put` rejects invalid JSON or field types; `flush` re-validates all entries, verifies the serialized output parses before writing, and checks the serialized UTF-8 byte size against the 1 MiB read limit — oversized states are rejected before any write (primary and backup stay untouched) and the store remains writable once the state shrinks. Writes use a unique temp file (`<name>.<uuid>.tmp`) + `fsync` + atomic rename, clean up the temp file on failure and leave the target untouched.
- On startup `shell.js` validates `boots`/`lastBoot`/`lastStop` with the same rules: invalid values never throw, are reset to defaults and are reported as `stateStatus: "corrupt"` with `stateIssues` (key names only, no values). When storage is read-only, write failures are caught, the report shows `lastFlush.ok=false` and records `storage:write-failed`, never claiming success; `HostLifecycle` skips flushing read-only storage on stop and logs the reason.
- File probe: `RoostShell.start()` writes `probe/last-boot.txt` (with a UTF-8 marker) in the private directory, reads it back and compares the exact content. Only an existing file with matching content yields `probe.ok`/report `ok: true`; missing file, non-persisted write, content mismatch or read/write exceptions return `ok: false` with a readable `reason`, and `HostLifecycle.start()` treats that as a failed start and cleans up half-initialized resources.

## Sample and verification results

The minimal module `roost.minimal` declares `inject: ["host", "storage"]`. Once mounted it:

1. receives the injected `host`/`storage` services and calls `ctx.provide("minimal.echo", ...)`;
2. completes an event roundtrip through `ctx.on("roost.ping")` and `ctx.emit("roost.pong")`;
3. registers reversible cleanup through `ctx.effect(...)` and the disposer returned by the module;
4. persists a boot counter and a last-stop marker, then reads them back and increments the counter on cold start;
5. writes a probe file in the private directory through the Host API and verifies its `sha256`.

Results (2026-12-31):

- **A. Gradle JVM unit tests**: `gradlew.bat testDebugUnitTest`, 4 test classes with 37 tests, all passing (HostBridge 4, StateStore 20, KernelEngine 5, HostLifecycle 8).
- **B. APK build**: `gradlew.bat assembleDebug` succeeded; `app-debug.apk` is about 7.84 MiB and contains `assets/roost/kernel.bundle.js`, `assets/roost/shell.js` and `libquickjs.so` for four ABIs.
- **C. JS tests**: `node --test packages/host-android/test/*.test.mjs`, 17 tests passing (shell state validation, read-only store and positive/negative probe cases).
- **D. MuMu runtime**: `adb connect 127.0.0.1:7555` online (Android 15); the old test package had a different signature, so it was uninstalled before installing this `app-debug.apk`. First cold start logged `HOST-ANDROID-READY` (`bootCount=1`, `stateStatus=ok`, `probe.ok=true`); the back key triggered `HOST-ANDROID-STOP` (`fibersAfter=0`, `fiberState=DISPOSED`, `activeEffects=0`); after `am force-stop`, a cold start restored `bootCount=2`, `restoredFromPrevious=1`, `previousStop.bootCount=1` with storage `LOADED`. Launching with injected nested invalid state (`boots=not-json`, `lastBoot={bad`) logged `status=RECOVERED_FROM_BACKUP`, `degraded=true`, created a `state.json.corrupt-<timestamp>` backup and continued with `bootCount=5`. Launching with a future version (`version=2`) logged `status=FUTURE_VERSION`, `readOnly=true`, `bootCount=0`, `lastFlush.ok=false`; stopping skipped flushing and the original file remained `{"version":2,"entries":{"boots":"9"}}`.

## Failure conditions and limitations

- If the Gradle wrapper cannot reach `services.gradle.org`, pre-populate the wrapper cache under a temporary `GRADLE_USER_HOME` with `gradle-9.6.0-bin.zip` from a mirror; its checksum must match `gradle-wrapper.properties`.
- If the local SDK root lacks the platform or build tools and cannot install them, both JVM tests and APK builds fail.
- If none of MuMu's adb ports (`7555`/`16384`/`5555`) reaches `device` state, runtime verification is impossible (A and B remain deliverable).
- This shell is a minimal verification artifact: single-threaded start, single kernel bundle, no ES module loader, JSON file storage (not SQLite), minimal Host API surface, and no network or real QQ integration.
