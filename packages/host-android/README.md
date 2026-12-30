---
id: HOST-ANDROID-README
title: host-android 最小 Android 壳
lang: zh-CN
type: package-readme
status: draft
updated: 2026-12-30
summary: 在 QuickJS-ng 中运行同一份 @roost/kernel，验证服务注入、事件往返、可逆清理、存储持久化与生命周期。
---

# host-android 最小 Android 壳

## 目的

本包是阶段 0 验证项 `T-08`（`host-android` 运行时可行性验证）的最小实现：以 Kotlin Android 壳内嵌 QuickJS-ng（经 `io.github.dokar3:quickjs-kt:1.1.4`），直接加载 `@roost/kernel` 的 TypeScript 编译产物（`packages/kernel/dist/index.js`），验证同一核心逻辑在移动端引擎中可运行，并验证存储持久化与生命周期管理。

## 结构

- `scripts/prepare-kernel.mjs`：零依赖 Node 脚本。先调用仓库本地 `tsc` 重编 `packages/kernel`，再将 `dist/index.js` 的 ESM `export` 语法剥离并包进单文件经典脚本，挂载为 `globalThis.RoostKernel`，输出到 `android/app/src/main/assets/roost/kernel.bundle.js`（生成物不入库）。不复制、不改写内核逻辑。
- `android/app/src/main/assets/roost/shell.js`：QuickJS 内执行的引导脚本。将 Kotlin 注册的 `__roost_*` 原生桥函数组装为 Host API 与版本化存储服务，挂载最小模块 `roost.minimal`，并导出 `RoostShell.start/ping/stop`。
- `android/app/src/main/kotlin/io/github/roostqq/hostandroid/`：
  - `HostBridge.kt`：最小 Host API（数据目录内文件读写、`now`、`uuid`、`sha256`），拒绝越界路径；纯 JVM 实现，JVM 单测与 Android 共用。
  - `StateStore.kt`：版本化 JSON 键值存储（`state.json`，格式版本 1），临时文件 + `fsync` + 原子重命名写入，并维护 `.bak`；主文件缺失或损坏时降级（损坏主文件隔离为 `.corrupt`，可回退备份）。
  - `KernelEngine.kt` / `QuickJsKernelEngine.kt`：QuickJS-ng 引擎封装；注册原生桥、求值内核包与引导脚本、驱动 `RoostShell`，失败时关闭运行时。
  - `HostLifecycle.kt`：生命周期控制器；`start()` 打开存储、创建引擎、挂载模块，`stop()` 释放内核上下文、关闭引擎、刷盘并关闭存储，`dispose()` 终结实例；均幂等，异常路径清理半初始化资源后重抛。
  - `HostAndroidApp.kt` / `MainActivity.kt`：最小 Android 接线；`Activity.onCreate` 启动、`onDestroy` 停止，界面提供 Ping/Stop 按钮。
- `android/`：Gradle 工程（AGP 9.4.0、Kotlin 2.4.21、Gradle 9.6.0、`minSdk 29`、`compileSdk/targetSdk 36`）。

## 环境版本

| 组件 | 版本 |
|---|---|
| JDK | OpenJDK 21.0.13.1 LTS |
| Gradle | 9.6.0（wrapper） |
| Android Gradle Plugin | 9.4.0 |
| Kotlin | 2.4.21 |
| quickjs-kt | 1.1.4（JVM 单测替换为 `quickjs-kt-jvm:1.1.4`） |
| Android SDK 平台 | `platforms;android-36`、`build-tools;36.0.0`/`37.0.0`、`platform-tools` |
| 模拟器 | MuMu（Android 15 / API 35，x86_64） |

## 构建与测试

```powershell
# 1) 生成内核包装资源（同时构建 @roost/kernel）
pnpm --filter @roost/host-android build

# 2) 准备本地 SDK 根（不修改系统级 Android SDK）
#    sdkmanager.bat --sdk_root=%TEMP%\roost-android-sdk "platforms;android-36" "build-tools;36.0.0" "platform-tools"
#    echo y | sdkmanager.bat --sdk_root=%TEMP%\roost-android-sdk --licenses

# 3) 设置环境并运行 JVM 单测与 APK 构建
$env:JAVA_HOME = 'C:\Program Files\Android\openjdk\jdk-21.0.13.1'
$env:ANDROID_HOME = "$env:TEMP\roost-android-sdk"
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:GRADLE_USER_HOME = "$env:TEMP\roost-android-work\gradle-home"
$env:GRADLE_OPTS = '-Xmx1024m -Dfile.encoding=UTF-8'
cd packages/host-android/android
.\gradlew.bat testDebugUnitTest --no-daemon --console=plain
.\gradlew.bat assembleDebug --no-daemon --console=plain
```

APK 输出：`packages/host-android/android/app/build/outputs/apk/debug/app-debug.apk`（不入库）。

## 样例与验证结论

最小模块 `roost.minimal` 声明 `inject: ["host", "storage"]`，挂载后：

1. 注入 `host`/`storage` 服务并 `ctx.provide("minimal.echo", ...)`；
2. 通过 `ctx.on("roost.ping")` 与 `ctx.emit("roost.pong")` 完成事件往返；
3. 用 `ctx.effect(...)` 与模块返回的 disposer 注册可逆清理；
4. 将启动计数与上次停止标记写入存储，冷启动后读回并递增；
5. 通过 Host API 在私有目录写入探针文件并校验 `sha256`。

验证结果（2026-12-30）：

- **A. Gradle JVM 单测**：`gradlew.bat testDebugUnitTest`，4 个测试类共 19 个用例全部通过（HostBridge 3、StateStore 6、KernelEngine 4、HostLifecycle 6）。
- **B. APK 构建**：`gradlew.bat assembleDebug` 成功；`app-debug.apk` 约 7.82 MiB，含 `assets/roost/kernel.bundle.js`、`assets/roost/shell.js` 与四个 ABI 的 `libquickjs.so`。
- **C. MuMu 实跑**：`adb connect 127.0.0.1:7555` 在线；安装并启动后输出 `HOST-ANDROID-READY`（`bootCount=1`）；返回键触发 `HOST-ANDROID-STOP`（`fibersAfter=0`、`fiberState=DISPOSED`、`activeEffects=0`、`engineClosed=true`）；`am force-stop` 后冷启动恢复为 `bootCount=2`、`restoredFromPrevious=1`、`previousStop.bootCount=1`、存储状态 `LOADED`。

## 失败条件与限制

- Gradle wrapper 直连 `services.gradle.org` 超时时，可将同校验和的 `gradle-9.6.0-bin.zip` 预先放入临时 `GRADLE_USER_HOME` 的 wrapper 缓存目录；校验和须与 `gradle-wrapper.properties` 一致。
- 本地 SDK 根缺少平台或构建工具且无法安装时，JVM 单测与 APK 构建均失败。
- MuMu 的 adb 端口（`7555`/`16384`/`5555`）均无法建立 `device` 状态时，无法完成运行时验证（A、B 仍可交付）。
- 本壳为最小验证实现：单线程启动、单内核包、无 ES 模块加载器、JSON 文件存储（非 SQLite）、Host API 仅覆盖最小面，不含网络与真实 QQ 接入。
