# Roost

[![ci](https://github.com/roost-qq/roost/actions/workflows/ci.yml/badge.svg)](https://github.com/roost-qq/roost/actions/workflows/ci.yml) [![CodeScene Average Code Health](https://codescene.io/projects/89866/status-badges/average-code-health)](https://codescene.io/projects/89866) [![codecov](https://codecov.io/gh/roost-qq/roost/branch/main/graph/badge.svg)](https://codecov.io/gh/roost-qq/roost)

[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-brightgreen.svg)](LICENSE) [![Node](https://img.shields.io/badge/node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org) [![pnpm](https://img.shields.io/badge/pnpm-12.15.0-F69220?logo=pnpm&logoColor=white)](https://pnpm.io) [![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md) [![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](CODE_OF_CONDUCT.md)

模块化、跨平台的机器人运行时：一个无界面内核（`@roost/kernel`）加可装卸模块；CLI、WebUI、桌面软件、DSH 插件与移动端都是同一内核加不同模块的组合结果。

> English: see [README.en.md](README.en.md).

## 当前状态

阶段 0 基础骨架（v0.1 开发中）：已包含内核、SDK 契约、Depot 解析辅助、`host-node` 宿主与 `roost` 命令行；业务模块（适配器、模型提供方、对话编排、市场、MCP 等）按路线图逐步加入。

## 仓库结构

| 路径 | 说明 |
|---|---|
| `packages/kernel` | 内核：可逆副作用、服务注入、Fiber 生命周期 |
| `packages/sdk` | 公开契约：模块清单类型、消息模型、服务接口、JSON Schema |
| `packages/depot` | 依赖解析：语义化版本约束、内容哈希、内容寻址存储布局 |
| `packages/host-node` | Node 外壳的 Host API 实现（唯一直接使用 `node:fs` 等原语的包） |
| `packages/cli` | `roost` 命令行（`version`、`doctor`、`module list`） |
| `docs/` | 术语表、架构决策记录、代码地图、机器可读索引 |
| `scenarios/` | 场景测试目录（骨架） |
| `rules/` | 规则库（骨架，规则即代码） |

## 快速开始

要求 Node ≥ 24（LTS）与 pnpm。

```bash
pnpm install
pnpm build
pnpm test
pnpm check:gen
node packages/cli/dist/cli.js doctor --json
ROOST_QQ_APP_ID=<appId> ROOST_QQ_CLIENT_SECRET=<secret> node packages/cli/dist/cli.js echo
```

## 许可

MPL-2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
