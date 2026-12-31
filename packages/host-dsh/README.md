---
id: PKG-HOST-DSH
title: "@roost/host-dsh DSH 宿主外壳插件"
lang: zh-CN
type: readme
status: active
updated: 2026-12-31
tags: [host, dsh, shell]
summary: 以 DeepSeek Harness（DSH）插件形态运行同一 @roost/kernel，挂载最小探针模块并产出激活证据。
related: [PKG-HOST-DSH-EN]
---

# @roost/host-dsh

## 用途

`@roost/host-dsh` 是 Roost 的 DSH 宿主外壳（`kind: shell`，`platforms: ["dsh"]`）。它以 DSH 0.4.0-rc.2 的 Cordis 插件形态装载，在 DSH 进程内创建同一个 `@roost/kernel` 内核，通过 `@roost/host-node` 的 `createNodeHostRuntime` 提供 `host@1` 服务并持有可释放全部数据库连接的 runtime，挂载最小演示模块 `host-dsh-probe`，完成一次事件往返，并把激活证据写入隔离数据目录。

本包只允许依赖 `@roost/*` 工作区包，不引入第三方依赖，也不直接导入 `node:*`。

## DSH 宿主环境

| 项 | 值 |
|---|---|
| DSH 桌面版 | `0.4.0-rc.2`（`runtime.json` 的 `desktopVersion`） |
| 自带 Node | `24.22.3`（Electron `44.11.5`，`ELECTRON_RUN_AS_NODE=1` 运行） |
| 自带 pnpm | `11.28.5` |
| 本包引擎约束 | `node >= 24` |

## 插件入口

- `name`：`roost-host`
- `inject`：`[]`（不依赖 DSH 服务，不会因可选服务缺失导致激活失败）
- `apply(ctx, options?)`：异步插件体；创建内核、挂载探针、完成事件往返、写证据并打印 `HOST-DSH-READY` 日志，返回异步清理函数（DSH Cordis 将 `apply` 的返回值收集为生命周期 disposer；同时注册 `ctx.effect`）。
- `cordis.patch.yml`：`insert` 一条 `id: roost-host`、`name: '@roost/host-dsh'` 的条目。
- `package.json`：`dsh.bundle.patch: "./cordis.patch.yml"`、`main: "./dist/index.js"`。

## 安装到 DSH profile

1. 构建工作区：`pnpm build`。
2. 在目标 profile 的 `package.json` 中把本包加入依赖与 bundle 列表：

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

3. 让 profile 的 `node_modules/@roost/host-dsh` 指向本包（`pnpm install` 会建立 link；也可在隔离环境用 junction 指向 `packages/host-dsh`）。
4. 用 `dsh --profile <name> --dump-config` 确认合成树中出现 `id: roost-host`。

## 隔离 DSH_HOME 验证

验证不得写入用户真实 `~/.dsh`。在临时目录复制 headless 模板作为隔离 `DSH_HOME`，并显式指定 `ROOST_DATA_DIR`：

```powershell
$H = "C:\Users\q9079\AppData\Local\Temp\roost-dsh-home-012"
$env:DSH_HOME = $H
$env:ROOST_DATA_DIR = "$H\roost-data-demo"
& "C:\Users\q9079\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" `
  --profile roost-demo --dump-config
& "C:\Users\q9079\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" `
  --profile roost-demo
```

最小 profile（`bundles: ["@roost/host-dsh"]`）实测输出（退出码 0）：

```text
HOST-DSH-READY plugin=@roost/host-dsh node=v24.22.3 platform=win32/x64 fibers=host-dsh-probe:ACTIVE roundTrip=ok evidence=C:\Users\q9079\AppData\Local\Temp\roost-dsh-home-012\roost-data-demo/evidence.json
```

带 headless 模板启动（`--profile headless ping`）同样先激活插件并写出证据与上述日志；随后因未提供模型凭据，DSH 以退出码 1 报 `MISSING_CREDENTIAL`（验证不调用真实模型、不使用真实凭据）。

## 数据目录与证据

| 环境变量 | 缺省 | 说明 |
|---|---|---|
| `ROOST_DATA_DIR` | `%TEMP%/roost-host-dsh`（按 `TEMP`/`TMPDIR`/`TMP`） | Host API 数据目录；不写入 `~/.dsh` |
| `ROOST_HOST_DSH_EVIDENCE` | `evidence.json` | 证据文件名或数据目录内的路径；绝对路径若越出数据目录会被 `host-node` 拒绝 |

证据 JSON 字段：

| 字段 | 说明 |
|---|---|
| `schema` | 固定 `roost.host-dsh.evidence@1` |
| `plugin` / `pluginName` | `@roost/host-dsh` / `roost-host` |
| `timestamp` / `pid` | ISO 时间与进程号 |
| `node` / `execPath` / `platform` / `arch` | 运行时证明（DSH 自带 Node 版本与可执行文件路径） |
| `runtime` | `node` / `v8` / `electron` 版本 |
| `dataDir` / `evidenceTarget` / `evidencePath` | 隔离数据目录与证据位置 |
| `kernel` | 激活状态与 fiber 快照（名称、状态） |
| `eventRoundTrip` | `probe.ping` → `probe.pong` 的事件往返结果与 token |
| `probe` | 探针服务名、定时器状态、收到事件数 |

## 探针模块与清理

`host-dsh-probe` 注入 `host@1`，提供 `host-dsh.probe@1`，监听 `probe.ping` 并回复 `probe.pong`，通过 `ctx.effect` 注册定时器副作用。清理函数先 `await kernel.dispose()` 释放 fiber、服务、监听器与定时器，再调用 `host-node` runtime 的 `closeAll()` 关闭经 `host.sql` 打开的全部连接（含探针或模块直接打开的连接）；重复调用幂等且不抛错。启动失败路径同样执行该清理。

`apply` 在注册 `ctx.effect` 时若抛出异常或返回被拒绝的 Promise，会立即释放内核、runtime 句柄与探针计时器，清理已挂载的上下文句柄，然后重抛原始错误。

## 已知限制与失败条件

- DSH 0.4.0-rc.2 的 Cordis 将 `apply` 返回值收集为 effect/disposer；本包同时注册 `ctx.effect`，两处均调用幂等的清理函数。
- 完整 headless 对话需要模型凭据；验证阶段不提供凭据，因此 headless 启动在插件激活后以 `MISSING_CREDENTIAL` 退出，属预期失败条件。
- DSH 进程直接退出时不一定触发 Cordis 卸载流程；可逆清理由进程内单测覆盖，真实 DSH 启动验证覆盖插件加载与激活。
- 证据只能写入 `ROOST_DATA_DIR` 允许的范围内（`@roost/host-node` 路径约束）；越界路径会报 `failed to write evidence` 并回滚已创建的内核。
