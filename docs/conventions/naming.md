---
id: CONV-NAMING
title: Roost 命名规范
lang: zh-CN
type: policy
status: active
updated: 2026-12-30
tags: [convention, naming, api, modules]
summary: Roost 包名、模块名、服务契约、事件、HTTP API、CLI、环境变量、配置键、代码与文档的统一命名规则。
related: [CONV-NAMING-EN]
---

# Roost 命名规范

适用全部 `roost-*` 仓库、模块、接口、命令与文档。原则：英文标识、语义明确、同类同形、可机器校验；禁止拼音与无意义缩写。

## 1. 包名与模块名

| 类型 | 包名 | 目录 | manifest `name` | 示例 |
|---|---|---|---|---|
| 核心基础设施 | `@roost/<name>` | `packages/<name>` | 不适用 | `@roost/kernel`、`@roost/sdk`、`@roost/depot`、`@roost/cli` |
| 外壳 `shell` | `@roost/host-<target>` | `packages/host-<target>` | `host-<target>` | `host-node`、`host-desktop`、`host-dsh`、`host-android`、`host-ios` |
| 适配器 `adapter` | `@roost/adapter-<platform>` | `packages/adapter-<platform>` | `adapter-<platform>` | `adapter-qq-official`、`adapter-onebot`、`adapter-telegram`、`adapter-satori` |
| 模型提供方 `ai-provider` | `@roost/ai-provider-<name>` | `packages/ai-provider-<name>` | `ai-provider-<name>` | `ai-provider-openai-compatible`、`ai-provider-anthropic`、`ai-provider-ollama`、`ai-provider-router` |
| 智能体 `agent` | `@roost/agent-<name>` | `packages/agent-<name>` | `agent-<name>` | `agent-command`、`agent-companion`、`agent-dsh`（`agent-core` 为共享库） |
| 功能 `feature` | `@roost/feature-<name>` | `packages/feature-<name>` | `feature-<name>` | `feature-persona`、`feature-memory`、`feature-mood`、`feature-market` |
| 存储 `storage` | `@roost/storage-<name>` | `packages/storage-<name>` | `storage-<name>` | `storage-sqlite`、`storage-vector` |
| 界面 `ui` | `@roost/ui-<name>` | `packages/ui-<name>` | `ui-<name>` | `ui-cli`、`ui-web`、`ui-desktop`、`ui-mobile`、`ui-dsh` |
| 面板 `panel` | `@roost/panel-<name>` | `packages/panel-<name>` | `panel-<name>` | `panel-overview` |
| 工具 `tool` | `@roost/tool-<name>` | `packages/tool-<name>` | `tool-<name>` | `tool-browser`、`tool-mcp-server` |

- 一律小写 kebab-case；平台与实现名用官方写法小写（`qq-official`、`openai-compatible`、`deepseek`）。
- 规划中出现的简称（如 `persona`、`memory`）是概念名，落地模块名为 `feature-persona`、`feature-memory`。历史遗留的基础功能包（如 `session-builtin`）保留既有名称，不追溯改名；新增功能模块一律用 `feature-<name>`。
- 第三方模块允许 `@<scope>/roost-<kind>-<name>`，`manifest.name` 仍为 `<kind>-<name>` 或 `<scope>-<kind>-<name>`，由市场审核约定。

## 2. 服务契约与事件

- 契约服务名：`<domain>[.<sub>]@<major>`，全小写点分；主号随不兼容变更递增。例：`memory@1`、`ai.chat@1`、`storage.kv@1`、`adapter@1`、`session@1`、`ui@1`、`tts@1`、`asr@1`。
- 具体实现 / 平台服务名：`<domain>.<name>@<major>`。例：`adapter.qq-official@1`；能力声明服务 `adapter.qq-official.capabilities@1`。
- 事件名：`<domain>.<past-tense-verb>`，全小写点分。例：`message.received`、`message.sent`、`session.rebuilt`、`module.loaded`、`config.changed`。
- 禁止使用冒号形式的服务名（`adapter:qq-official` 之类）；例外：模块 `provides` 中的 `platform:<name>`（如 `platform:qq-official`、`platform:local`）是平台声明标识，不是服务契约，不受本条约束。

## 3. HTTP 接口与 JSON

- 路径：`/api/v1/<resource>`，资源名复数 kebab-case；子资源用路径段（`/api/v1/modules/<name>/config`）；查询参数 camelCase。
- 事件流：`/api/v1/events`（WebSocket / SSE），事件名与内核事件一致。
- JSON 字段：camelCase；布尔用 `is` / `has` / `can` 前缀；时间戳为毫秒整数（`timestamp`、`createdAt`），时长带单位后缀（`timeoutMs`、`ttlSeconds`）。
- 错误体：`{ "ok": false, "error": { "code": "ROOST-E-<DOMAIN>-<NNN>", "message": "...", "hint": "...", "docsUrl": "..." } }`；错误码域用大写模块域（`CLI`、`ADAPTER-QQ`、`DEPOT`、`KERNEL`、`MCP`、`MARKET`）。
- 成功体：`{ "ok": true, ... }`（CLI `--json` 与 HTTP 一致）。

## 4. CLI 与配置

- 二进制 `roost`；子命令 `roost <group> <verb> [args]`，group 为单数名词（`module`、`deps`、`market`、`sandbox`、`mcp`、`data`、`service`、`feed`），verb 为动词或动词短语（`list`、`add`、`remove`、`install`、`search`、`verify`、`replay`、`autoremove`、`cleanup`）。
- 例外：`roost test:scenario` 为 pnpm 脚本别名（`pnpm test:scenario` 复合命令）——冒号形式仅存在于 npm/pnpm 脚本名，不属于 CLI 子命令动词规范。
- 选项 `--kebab-case`；布尔选项不加 `--no-` 前缀以外的变体；`--json` 全局可用。
- 环境变量：`ROOST_<UPPER_SNAKE>`，例 `ROOST_DATA_DIR`、`ROOST_LANG`、`ROOST_QQ_APP_ID`、`ROOST_QQ_CLIENT_SECRET`。
- 配置文件与 manifest 键：camelCase（`appId`、`clientSecret`、`wsUrl`、`apiBase`、`tokenEndpoint`、`licenseClass`、`sourceUrl`、`aiHints`）。
- 存储键 / 表前缀：`<module>_<name>` 小写 snake_case（如 `feature_memory_entries`），由模块名派生。

## 5. TypeScript 代码

- 文件与目录：kebab-case（`access-token.ts`、`host-node/`）。
- 类型 / 接口 / 类 / 枚举：PascalCase，不加 `I` 前缀；选项类型以 `Options` 结尾，配置以 `Config` 结尾。
- 函数、变量、参数：camelCase；布尔变量 `is` / `has` / `can` 前缀；异步函数用动词（`fetchToken`、`sendMessage`）。
- 常量：模块级不变常量 `UPPER_SNAKE`（`QQ_OFFICIAL_CAPABILITIES`）；导出常量集合可用 PascalCase（`CONTRACTS`）。
- 导出：具名导出优先，禁止默认导出；一个文件只导出与其文件名对应的主实体。
- 文件头 SPDX：`// SPDX-License-Identifier: MPL-2.0`（shebang 文件放第 2 行）。

## 6. 测试、文档与版本

- 测试文件：`packages/<pkg>/test/<topic>.test.mjs`；测试名英文句子式；场景 id：`SC-<MODULE>-<NNN>`（模块名大写），文件 `scenarios/<module>/<slug>.scenario.yaml`（实际文件名带 `.scenario` 中缀，与规范 §1 的一事一文件风格一致）。
- 文档编号：`ADR-NNNN`、`ARCH-NNN`、`POLICY-NNN`、`CONV-<NAME>`、`GLOSSARY`、`ROOST-PLAN-001`、`CONSTRAINT-<NAME>`（真机/平台约束台账）；规则编号 `R-<NNN>`。
- 分支：`feat|fix|chore|docs|refactor/<kebab>`；提交：Conventional Commits 英文，scope 用包基名（`feat(adapter-qq-official): ...`）；标签 `vX.Y.Z`；产品版本语义化版本。
- 素材与资产：`<module>/<kind>/<name>`（如 `feature-persona/packs/default`）。

## 7. 禁止项

- 拼音命名、中文目录名、下划线包名、复数与单数混用、重复 `roost-` 前缀（scope 已表达）、冒号服务名、默认导出、无单位的时间/大小字段。
