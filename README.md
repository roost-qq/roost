# Roost

[![ci](https://github.com/roost-qq/roost/actions/workflows/ci.yml/badge.svg)](https://github.com/roost-qq/roost/actions/workflows/ci.yml) [![CodeScene Average Code Health](https://codescene.io/projects/89866/status-badges/average-code-health)](https://codescene.io/projects/89866) [![CodeScene Hotspot Code Health](https://codescene.io/projects/89866/status-badges/hotspot-code-health)](https://codescene.io/projects/89866) [![codecov](https://codecov.io/gh/roost-qq/roost/branch/main/graph/badge.svg)](https://codecov.io/gh/roost-qq/roost)

[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-brightgreen.svg)](LICENSE) [![Node](https://img.shields.io/badge/node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org) [![pnpm](https://img.shields.io/badge/pnpm-12.15.0-F69220?logo=pnpm&logoColor=white)](https://pnpm.io) [![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md) [![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](CODE_OF_CONDUCT.md)

Roost 是一个模块化、多平台、多模态的**智能体运行时（Agent Runtime）**：一个无界面内核（`@roost/kernel`）加可装卸模块，面向聊天、语音、图像、传感器、工具调用与设备/自动化输出；CLI、WebUI、桌面软件、DSH 插件、移动端与服务端都是同一内核加不同模块的组合结果。

> English: see [README.en.md](README.en.md).

## 当前状态

**0.1 基础对话闭环（开发中）**：已打通「消息接入 → 触发 → 会话上下文 → 模型调用 → 输出（分片/降级/限速）」的同一内核链路，包含 CLI（`run`/`chat`/`serve`/`sandbox`）、WebUI 对话与沙箱、QQ 官方适配器、OpenAI 兼容模型提供方、SQLite 键值/会话存储、会话作用域、本地适配器、零安装 `lite-cli` 产物、场景测试与质量门禁。0.1 仍在收尾（真实模型/真机联调、表情语义与多模态输入/输出扩展面抽象），尚未发布稳定版。

方向不止聊天：后续通过平台中立的输入/输出契约（多模态输入：语音/图像/文件/传感器/事件；结构化输出：文本/语音/图像/动作/设备/Webhook）与能力协商逐步接入更多场景；桌面/移动/市场/MCP 等见规划文档。

## 仓库结构

| 路径 | 说明 |
|---|---|
| `packages/kernel` | 内核：可逆副作用、服务注入、Fiber 生命周期与失败回滚 |
| `packages/sdk` | 公开契约：模块清单、消息/会话/宿主/提供方等接口与 JSON Schema |
| `packages/depot` | 依赖解析：语义化版本约束、内容哈希与依赖图清理 |
| `packages/host-node` | Node 外壳 Host API（文件、SQLite、哈希、时间等） |
| `packages/host-dsh` / `packages/host-android` | DSH 与 Android 宿主外壳/最小验证壳 |
| `packages/runtime` | 共享运行时装配：配置校验/脱敏、宿主+存储+会话+模型+智能体+适配器、失败清理 |
| `packages/adapter-qq-official` | QQ 官方机器人平台适配器（网关、消息收发、表情语义、被动回复） |
| `packages/adapter-local` | 本地进程内平台适配器（CLI 对话/WebUI/沙箱共用） |
| `packages/ai-provider-openai-compatible` | OpenAI 兼容 `/chat/completions` 模型提供方（流式、重试、脱敏） |
| `packages/agent-core` | 智能体共享文本工具（Markdown 降级、分片、截断、脱敏、错误摘要） |
| `packages/agent-command` | 对话智能体模块（触发路由、会话上下文、模型调用、输出、管理指令） |
| `packages/storage-sqlite` / `packages/session-builtin` | SQLite KV 存储与按作用域会话历史/窗口/重置 |
| `packages/cli` | `roost` 命令行入口（分发到 `ui-cli` 等模块） |
| `packages/ui-cli` | CLI 命令目录/审计与 `run`/`chat`/`serve`/`sandbox` 命令实现 |
| `packages/ui-web` | 零依赖 WebUI（对话/沙箱页面 + HTTP API/SSE 服务端） |
| `packages/test-kit` / `packages/scenario-core` | 测试夹具（沙箱适配器/伪模型/故障注入）与场景 YAML 解析/运行器 |
| `packages/pack` | 功能包清单校验与 CLI 辅助 |
| `docs/` / `scenarios/` / `rules/` | 文档、场景测试与规则库 |

## 快速开始

要求 Node ≥ 24（LTS）与 pnpm。

```bash
pnpm install
pnpm build
pnpm test
pnpm check:gates
pnpm check:gen
node packages/cli/dist/cli.js doctor --json
```

零安装产物（仅需 Node 运行 `dist/lite-cli`）：

```bash
pnpm build:lite
node dist/lite-cli/roost.mjs --help
```

可用 `pnpm build:lite -- --out <dir>` 指定新的或空的输出目录；非空外部目录默认拒绝覆盖，仅当确认可替换时追加 `--force`（将清空目标目录原有内容）。

常用命令（`--json` 提供机器可读输出）：

```bash
node packages/cli/dist/cli.js sandbox --headless --json    # 离线沙箱（假模型，不触网）
ROOST_AI_BASE_URL=<url> ROOST_AI_API_KEY=<key> ROOST_AI_MODEL=<model> \
  node packages/cli/dist/cli.js chat --json                 # 本地 CLI 对话（同一内核）
ROOST_AI_BASE_URL=<url> ROOST_AI_API_KEY=<key> ROOST_AI_MODEL=<model> \
  node packages/cli/dist/cli.js serve --port 8787 --json    # 本地 WebUI（仅 127.0.0.1）
ROOST_QQ_APP_ID=<appId> ROOST_QQ_CLIENT_SECRET=<secret> \
ROOST_AI_BASE_URL=<url> ROOST_AI_API_KEY=<key> ROOST_AI_MODEL=<model> \
  node packages/cli/dist/cli.js run --json                  # QQ 完整对话机器人
```

> 模型凭据通过 `ROOST_AI_*`、QQ 凭据通过 `ROOST_QQ_*` 环境变量注入，不写入仓库；详见 `packages/runtime/README.md` 与各包 README。`run`/`chat`/`serve`/`sandbox` 共享同一 runtime 装配，`echo` 保留为最小回显诊断命令。

## 文档与规划

- 产品规划：[docs/plan/product-plan-v1.6.md](docs/plan/product-plan-v1.6.md) · [English summary](docs/plan/product-plan-v1.6.en.md)
- 术语表：[docs/GLOSSARY.md](docs/GLOSSARY.md) · [English](docs/GLOSSARY.en.md)
- 架构决策：[docs/adr/](docs/adr/) · 真机/平台约束台账：[docs/constraints/](docs/constraints/) · 质量与边界约定：[docs/conventions/](docs/conventions/)（[运行时与生命周期](docs/conventions/runtime-lifecycle.md)、[错误与可观测性](docs/conventions/observability-errors.md)、[边界与安全默认](docs/conventions/boundaries.md)） · 规则库：[rules/](rules/)
- 面向 AI 的入口：[AGENTS.md](AGENTS.md) · [llms.txt](llms.txt)

## 质量门禁

CI 依次执行 `install --frozen-lockfile`、`build`、`test:scenario`、`typecheck`、`check:gen`、`check:gates` 与 `test:coverage`（Codecov 上传不阻塞）；分支保护必需检查为 `test`、`CodeScene Code Health Review (main)` 与 `codecov/patch`（strict，分支须基于最新 main）。`check:gates` 的 `docs` 门禁除中英配对与 front-matter 外，还校验相对链接与标题锚点、禁词与过程痕迹、规划版本与术语表一致性、ADR 编号唯一性、真机/平台约束台账 ID 与配对、README 中英 CodeScene 平均/热点动态徽章及 ci/codecov 徽章；`module-size` 门禁依据 `scripts/budget-baseline.json` 冻结各包既有预算基线（manifest `budget` 只可收紧，基线文件缺失或无效即失败）。CodeScene 平均/热点徽章与 codecov 徽章为质量追踪信号，判定以必需检查为准。

## 许可

代码 MPL-2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)；文档许可按规划 T-07 决定（未定案）。
