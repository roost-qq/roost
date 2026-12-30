---
id: HOST-ANDROID-README-EN
title: host-android minimal Android shell
lang: en
type: package-readme
status: draft
updated: 2026-12-30
summary: Runs the same @roost/kernel in QuickJS-ng and verifies service injection, event roundtrip, reversible cleanup, storage persistence and lifecycle.
---

# host-android minimal Android shell

## Purpose

This package is the minimal implementation of phase-0 verification item `T-08` (`host-android` runtime feasibility). A minimal Kotlin Android shell embeds QuickJS-ng (via `io.github.dokar3:quickjs-kt:1.1.4`) and evaluates the compiled TypeScript output of `@roost/kernel` (`packages/kernel/dist/index.js`), verifying that the same core logic runs on a mobile engine together with storage persistence and lifecycle management.

## Structure

- `scripts/prepare-kernel.mjs`: zero-dependency Node script. It rebuilds `packages/kernel` with the repository's local `tsc`, strips ESM `export` syntax from `dist/index.js`, wraps the code in a single classic script that assigns `globalThis.RoostKernel`, and writes `android/app/src/main/assets/roost/kernel.bundle.js` (generated, not committed). Kernel logic is neither copied nor rewritten.
- `android/app/src/main/assets/roost/shell.js`: bootstrap evaluated inside QuickJS. It turns the `__roost_*` native bridge functions registered by Kotlin into the Host API and a versioned storage service, mounts the minimal module `roost.minimal`, and exposes `RoostShell.start/ping/stop`.
- `android/app/src/main/kotlin/io/github/roostqq/hostandroid/`:
  - `HostBridge.kt`: minimal Host API (file access confined to the data directory, `now`, `uuid`, `sha256`); pure JVM so JVM tests and Android share it.
  - `StateStore.kt`: versioned JSON key/value store (`state.json`, format version 1) with temp-file + `fsync` + atomic rename and a `.bak` copy; missing or corrupt primary degrades gracefully (corrupt primary is quarantined as `.corrupt`, backup is used when valid).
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

## Sample and verification results

The minimal module `roost.minimal` declares `inject: ["host", "storage"]`. Once mounted it:

1. receives the injected `host`/`storage` services and calls `ctx.provide("minimal.echo", ...)`;
2. completes an event roundtrip through `ctx.on("roost.ping")` and `ctx.emit("roost.pong")`;
3. registers reversible cleanup through `ctx.effect(...)` and the disposer returned by the module;
4. persists a boot counter and a last-stop marker, then reads them back and increments the counter on cold start;
5. writes a probe file in the private directory through the Host API and verifies its `sha256`.

Results (2026-12-30):

- **A. Gradle JVM unit tests**: `gradlew.bat testDebugUnitTest`, 4 test classes with 19 tests, all passing (HostBridge 3, StateStore 6, KernelEngine 4, HostLifecycle 6).
- **B. APK build**: `gradlew.bat assembleDebug` succeeded; `app-debug.apk` is about 7.82 MiB and contains `assets/roost/kernel.bundle.js`, `assets/roost/shell.js` and `libquickjs.so` for four ABIs.
- **C. MuMu runtime**: `adb connect 127.0.0.1:7555` online; after install and launch the log shows `HOST-ANDROID-READY` (`bootCount=1`); the back key triggers `HOST-ANDROID-STOP` (`fibersAfter=0`, `fiberState=DISPOSED`, `activeEffects=0`, `engineClosed=true`); after `am force-stop`, a cold start restores `bootCount=2`, `restoredFromPrevious=1`, `previousStop.bootCount=1` with storage status `LOADED`.

## Failure conditions and limitations

- If the Gradle wrapper cannot reach `services.gradle.org`, pre-populate the wrapper cache under a temporary `GRADLE_USER_HOME` with `gradle-9.6.0-bin.zip` from a mirror; its checksum must match `gradle-wrapper.properties`.
- If the local SDK root lacks the platform or build tools and cannot install them, both JVM tests and APK builds fail.
- If none of MuMu's adb ports (`7555`/`16384`/`5555`) reaches `device` state, runtime verification is impossible (A and B remain deliverable).
- This shell is a minimal verification artifact: single-threaded start, single kernel bundle, no ES module loader, JSON file storage (not SQLite), minimal Host API surface, and no network or real QQ integration.
