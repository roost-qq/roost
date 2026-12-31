---
id: HOST-ANDROID-README
title: host-android 最小 Android 壳
lang: zh-CN
type: package-readme
status: draft
updated: 2027-01-01
summary: 在 QuickJS-ng 中运行同一份 @roost/kernel，验证服务注入、事件往返、可逆清理、存储持久化与生命周期。
tags: [host, android, shell, verification]
related: [HOST-ANDROID-README-EN]
---

# host-android 最小 Android 壳

## 目的

本包是阶段 0 验证项 `T-08`（`host-android` 运行时可行性验证）的最小实现：以 Kotlin Android 壳内嵌 QuickJS-ng（经 `io.github.dokar3:quickjs-kt:1.1.4`），直接加载 `@roost/kernel` 的 TypeScript 编译产物（`packages/kernel/dist/index.js`），验证同一核心逻辑在移动端引擎中可运行，并验证存储持久化与生命周期管理。

## 结构

- `scripts/prepare-kernel.mjs`：零依赖 Node 脚本。先调用仓库本地 `tsc` 重编 `packages/kernel`，再将 `dist/index.js` 的 ESM `export` 语法剥离并包进单文件经典脚本，挂载为 `globalThis.RoostKernel`，输出到 `android/app/src/main/assets/roost/kernel.bundle.js`（生成物不入库）。不复制、不改写内核逻辑。
- `android/app/src/main/assets/roost/shell.js`：QuickJS 内执行的引导脚本。将 Kotlin 注册的 `__roost_*` 原生桥函数组装为 Host API 与版本化存储服务，校验嵌套状态 JSON（非法值按损坏处理并重置为默认值，不阻断启动），挂载最小模块 `roost.minimal`，并导出 `RoostShell.start/ping/stop`。
- `android/app/src/main/kotlin/io/github/roostqq/hostandroid/`：
  - `HostBridge.kt`：最小 Host API（数据目录内文件读写、`now`、`uuid`、`sha256`），拒绝越界路径；文件写入使用唯一临时文件 + `fsync` + 原子重命名并在失败时清理临时文件；纯 JVM 实现，JVM 单测与 Android 共用。
  - `StateStore.kt`：版本化 JSON 键值存储（`state.json`，格式版本 1），临时文件 + `fsync` + 原子重命名写入，并维护 `.bak`；读取区分缺失、正常、损坏、I/O 失败与未来版本，仅损坏走备份恢复路径，其余只读保护原文件（详见下节）。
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

## 状态语义与文件探针

`StateStore` 的读取结果（`LoadResult` / `statusJson`）携带 `status`、`degraded`、`readOnly`、`reason`、`backupPath`：

| 状态 | 触发条件 | 处理 | 写入 |
|---|---|---|---|
| `MISSING` | 主文件与备份均不存在（或备份损坏） | 以空状态启动 | 允许 |
| `LOADED` | 版本为 1 且外层/嵌套结构合法 | 加载条目 | 允许 |
| `RECOVERED_FROM_BACKUP` | 主文件缺失或损坏（已备份）且 `.bak` 合法 | 回退备份条目 | 允许 |
| `CORRUPT` | JSON 语法错误、根非对象、版本缺失/过低、`entries` 非对象或值非字符串、嵌套 JSON 非法、已知字段类型错误、空/截断/超大文件 | 原文件唯一备份为 `state.json.corrupt-<毫秒时间戳>[-序号]` 后回退 `.bak` 或默认状态；备份失败时保留原文件并转为只读 | 仅备份成功且备份非未来版本/IO 错误时允许 |
| `IO_ERROR` | 读取失败（权限/磁盘/目录占位/超限） | 不备份、不覆盖，原文件保留 | 拒绝（`IllegalStateException`，只读） |
| `FUTURE_VERSION` | 版本号大于 1（主文件或备份） | 不备份、不恢复、不降级覆盖，原文件保留 | 拒绝（`IllegalStateException`，只读） |

- 嵌套校验：每个条目的值必须是严格 JSON；`boots` 为非负整数，`lastBoot` 为 `{at: 非负数字, uuid: 非空字符串, bootCount: 非负整数}`，`lastStop` 为 `{at: 非负数字, bootCount: 非负整数}`，未知键允许任意合法 JSON。`put` 拒绝非法 JSON/字段类型，`flush` 写入前再次校验全部条目并确认序列化结果可解析，且按 UTF-8 字节数检查序列化结果不超过 1 MiB 读取上限——超限拒绝写入（主文件与备份均不改动），收缩状态后可继续写入；写入使用唯一临时文件（`<name>.<uuid>.tmp`）+ `fsync` + 原子重命名，失败时清理临时文件且不改动目标文件。
- `shell.js` 在启动时用相同规则校验 `boots`/`lastBoot`/`lastStop`：非法值不抛错，重置为默认状态并在启动报告中标记 `stateStatus: "corrupt"` 与 `stateIssues`（键名，不含值）。存储只读时写入失败被捕获，报告 `lastFlush.ok=false` 并记录 `storage:write-failed`，不会假报保存成功；`HostLifecycle` 在只读存储下停止时跳过刷盘并记录只读原因。
- 文件探针：`RoostShell.start()` 在私有目录写入 `probe/last-boot.txt`（含 UTF-8 标记）后回读并逐字比较，只有文件存在且内容一致才令 `probe.ok`/报告 `ok` 为 `true`；文件缺失、写入未落盘、内容不符或读写抛错均返回 `ok:false` 与可读 `reason`，`HostLifecycle.start()` 据此判定启动失败并清理半初始化资源。

## 样例与验证结论

最小模块 `roost.minimal` 声明 `inject: ["host", "storage"]`，挂载后：

1. 注入 `host`/`storage` 服务并 `ctx.provide("minimal.echo", ...)`；
2. 通过 `ctx.on("roost.ping")` 与 `ctx.emit("roost.pong")` 完成事件往返；
3. 用 `ctx.effect(...)` 与模块返回的 disposer 注册可逆清理；
4. 将启动计数与上次停止标记写入存储，冷启动后读回并递增；
5. 通过 Host API 在私有目录写入探针文件并校验 `sha256`。

验证结果（2026-12-31）：

- **A. Gradle JVM 单测**：`gradlew.bat testDebugUnitTest`，4 个测试类共 37 个用例全部通过（HostBridge 4、StateStore 20、KernelEngine 5、HostLifecycle 8）。
- **B. APK 构建**：`gradlew.bat assembleDebug` 成功；`app-debug.apk` 约 7.84 MiB，含 `assets/roost/kernel.bundle.js`、`assets/roost/shell.js` 与四个 ABI 的 `libquickjs.so`。
- **C. JS 测试**：`node --test packages/host-android/test/*.test.mjs` 共 17 个用例通过（含壳状态校验、只读存储与探针正反例）。
- **D. MuMu 实跑**：`adb connect 127.0.0.1:7555` 在线（Android 15）；因既有测试包签名不一致，卸载旧包后安装本次 `app-debug.apk`。冷启动首次输出 `HOST-ANDROID-READY`（`bootCount=1`、`stateStatus=ok`、`probe.ok=true`）；返回键触发 `HOST-ANDROID-STOP`（`fibersAfter=0`、`fiberState=DISPOSED`、`activeEffects=0`）；`am force-stop` 后冷启动恢复 `bootCount=2`、`restoredFromPrevious=1`、`previousStop.bootCount=1`、存储 `LOADED`。注入嵌套非法状态（`boots=not-json`、`lastBoot={bad`）后启动：`status=RECOVERED_FROM_BACKUP`、`degraded=true`、生成 `state.json.corrupt-<时间戳>` 备份并继续 `bootCount=5`。注入未来版本（`version=2`）后启动：`status=FUTURE_VERSION`、`readOnly=true`、`bootCount=0`、`lastFlush.ok=false`，返回键停止跳过刷盘，原文件内容保持 `{"version":2,"entries":{"boots":"9"}}` 不变。

## 失败条件与限制

- Gradle wrapper 直连 `services.gradle.org` 超时时，可将同校验和的 `gradle-9.6.0-bin.zip` 预先放入临时 `GRADLE_USER_HOME` 的 wrapper 缓存目录；校验和须与 `gradle-wrapper.properties` 一致。
- 本地 SDK 根缺少平台或构建工具且无法安装时，JVM 单测与 APK 构建均失败。
- MuMu 的 adb 端口（`7555`/`16384`/`5555`）均无法建立 `device` 状态时，无法完成运行时验证（A、B 仍可交付）。
- 本壳为最小验证实现：单线程启动、单内核包、无 ES 模块加载器、JSON 文件存储（非 SQLite）、Host API 仅覆盖最小面，不含网络与真实 QQ 接入。
