# AGENTS.md

本文件是 AI 与自动化工具进入本仓库的入口。阅读顺序：`llms.txt` → `docs/index.json` → 本文件路由表 → 目标包源码 → `pnpm test` 自证。

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm install` | 安装工作区依赖 |
| `pnpm build` | 按依赖顺序编译全部包到 `dist/` |
| `pnpm test` | 对 TypeScript 源码（Node 原生类型剥离）运行 `node --test` 测试 |
| `pnpm test:coverage` | 运行测试并同时产出 `test-report.junit.xml` 与 `coverage/lcov.info`（按 `src/*.ts` 统计） |
| `pnpm typecheck` | 仅类型检查，不产出 |
| `pnpm gen:commands` | 从 CLI 命令目录（`packages/ui-cli/src/catalog.ts`）生成 `docs/commands.json`（需先 `pnpm build`） |
| `pnpm build:lite` | 生成零安装 `lite-cli` 产物到 `dist/lite-cli`（可用 `-- --out <dir>` 指定空/新目录；非空外部目录默认拒绝，仅工具自有产物或显式 `--force` 可替换；需先 `pnpm build`） |
| `pnpm check:gen` | 校验生成物（`docs/CODEMAP.md`、`docs/index.json`、`docs/commands.json`）与重跑一致 |
| `pnpm test:scenario` | 运行 `scenarios/` 场景测试（需先 `pnpm build`） |
| `pnpm check:gates` | 运行质量门禁（L1 依赖与导入、SPDX 与许可、单文件行数、文档配对与 front-matter、文档相对链接/锚点、禁词与过程痕迹、规划版本与术语表一致性、README 动态徽章、生成物一致性、`tests-audit` 审计、`coverage-source` 覆盖率口径） |
| `node packages/cli/dist/cli.js doctor --json` | 环境自检（机器可读） |

## 修改路由表

| 要改什么 | 去哪里 |
|---|---|
| 模块生命周期、服务注入、可逆副作用 | `packages/kernel/src/index.ts` |
| 模块清单字段、消息模型、服务契约 | `packages/sdk/src/index.ts`、`packages/sdk/schemas/manifest.schema.json` |
| 版本约束、哈希、存储布局 | `packages/depot/src/index.ts` |
| Host API（文件、哈希、时间、UUID） | `packages/host-node/src/index.ts` |
| 命令行子命令与 JSON 输出 | `packages/cli/src/cli.ts`（分发）、`packages/ui-cli/src/`（目录/审计/run/chat）、`packages/runtime/src/`（装配） |
| 架构决策 | `docs/adr/`（中英配对，新增下一条编号） |
| 术语译法 | `docs/GLOSSARY.md` 与 `docs/GLOSSARY.en.md` |
| 运行时装配、模块生命周期、消息与智能体执行链路 | `docs/conventions/runtime-lifecycle.md`、`packages/runtime/src/runtime.ts`、`packages/kernel/src/index.ts` |
| 错误模型、可观测性、故障溯源与诊断 | `docs/conventions/observability-errors.md` |

## 硬约束

- 源码以 TypeScript 为准；测试直接运行 TypeScript 源码（Node 原生类型剥离 + 测试加载器）；发布产物由 `tsc` 生成到 `dist/` 并做 CLI 冒烟。
- 运行时零外部依赖：内核与基础包只使用 Node 内置与 Web 标准，`dependencies` 保持为空（工作区引用除外）。
- `node:*` 直接导入按 L1 白名单（`scripts/check-l1.mjs` 的 `NODE_ALLOWLIST`）：`host-node` 与 `cli` 全部，`depot` 仅 `node:crypto`，`ui-cli` 仅 `node:fs`/`node:path`，`ui-web` 仅 `node:http`/`node:fs`/`node:path`/`node:url`/`node:os`；其余包一律经 Host API 访问。
- 单文件 ≤ 800 行；具名导出；无全局单例；跨模块只经公开契约。
- 模块规模预算：单包 `src` 行数 / 文件数 / 导出数由 `pnpm check:gates` 内部的 module-size 检查约束（基础包 ≤ 1200 行，其余 ≤ 2000 行；文件 ≤ 12；`index.ts` 导出 ≤ 30；manifest `budget` 只可收紧），超出须拆分；`scripts/budget-baseline.json` 冻结各包既有预算基线（并与受保护目标分支基线逐包逐维度核对，缺失/解析失败/未知键/非正整数/超默认上限/删改既有维度/高于基线均失败），不得删改基线以放宽既有预算；更严的三级预算（文件 300 / 内核核心 400 / 导出 ≤ 20）为后续收紧目标。
- 扩展、抽取与拆分：不得为了让功能通过而放宽 `manifest budget`/冻结基线，超预算只能迁移到新模块或新包、抽取公共 L1 库、把契约族拆为 `@roost/contracts-*` 叶子包（零依赖，由 `@roost/sdk` 再导出）或等量重构；被 ≥2 个真实消费者重复使用、无状态、无平台依赖且边界稳定的能力应抽为 L1 纯库（零外部依赖、无 `node:*`、无全局状态；保留既有公共导出/行为/测试并删除本地副本）；当前改动面之外的可复用发现登记待办，不得越界顺手修改或留下两套实现。详见 `docs/conventions/runtime-lifecycle.md`。
- 运行时与错误溯源：同一服务名同一时间只允许一个已提交实例；服务与监听以模块激活提交为准发布，注销绑定注册令牌/实例，同实例卸载幂等且单项清理失败不中断其余清理、最终仍撤销全部服务/监听；外部动作一旦可能发生，取消/超时/断连不得报为未执行，发送/提交/操作需保留可核对事实；错误与日志按稳定码/阶段/脱敏摘要输出，不回显正文、工具参数或密钥；详见 `docs/conventions/observability-errors.md`。
- 新文件带 SPDX 头：`// SPDX-License-Identifier: MPL-2.0`。
- 文档中英配对（`foo.md` + `foo.en.md`）：`docs/` 结构化文档与包 README 带 YAML front-matter（英文 id 为中文 id + `-EN`，英文侧 `translationOf` 指向中文）；根 README/CONTRIBUTING、`AGENTS.md`、`SECURITY.md`、`rules/*`、`docs/CODEMAP.md`、`scenarios/README.md` 为豁免；正式书面语。ADR 文件名 `NNNN-slug.md` 且编号唯一；真机/平台约束台账位于 `docs/constraints/<slug>.md`（`id: CONSTRAINT-<NAME>`，中英配对），涉及平台能力/客户端表现的改动前必须先查台账，二者均由文档门禁校验。
- 生成物（`docs/CODEMAP.md`、`docs/index.json`、`docs/commands.json`）不得手改，运行 `pnpm gen:codemap` / `pnpm gen:docs-index` / `pnpm gen:commands` 重生成。
- 修改后运行 `pnpm build && pnpm test && pnpm test:scenario && pnpm typecheck && pnpm check:gen && pnpm check:gates`（与 CI 一致），全绿方可提交；分支保护必需检查为 `test`、`CodeScene Code Health Review (main)` 与 `codecov/patch`（开启 strict，分支须基于最新 main）。
- 命名遵循 `docs/conventions/naming.md`（中英配对）：包名、模块名、服务契约（`<domain>.<name>@<major>`）、事件（`<domain>.<past-tense-verb>`）、HTTP 路径、CLI、环境变量、错误码统一格式。
- **边界与安全默认（规则 R-006–R-009，细则见 `docs/conventions/boundaries.md` 中英配对）**：
  - 身份/复合键必须结构化解析与编码（限定 `platform:id` 与无冒号纯 id 分离；禁止裸拼接作安全键），未支持配置/保留字段必须显式拒绝（fail-closed），安全控制读写失败默认拒绝并写后确认；
  - 模块安装/生命周期必须原子化（`apply` 失败逆序回滚，不留监听/服务/定时器；内核 `startFiber` 失败自动执行 disposer）；
  - 事件模块必须按 `platform + botAccount(+channel/成员)` 过滤来源并核验账户，回复只回来源入口；
  - 密钥脱敏覆盖主密钥与全部认证头值及所有错误/日志表面（含 cause 链/statusText/流内错误/回调）；等待与清理必须可取消或有界（含 `reader.cancel`、退避、逐事件取消）；失败回合不进入历史；
  - 每个涉及边界的变更必须先在变更说明中包含威胁模型与负向测试矩阵，验收由验收方独立构造对抗探针（验收按复盘 PM-0001/PM-0002 的闭环要求执行）；缺陷修复须附复盘/规则更新。

## CodeScene

每次改码后执行 Code Health 检查，保证改动不引入退化：

After changing code, run `code_health_review` on the changed files. If Code Health drops, fix the issues, run the review again, and use `code_health_score` to confirm the result. Before finishing, run `pre_commit_code_health_safeguard` and only stop when it passes.

中文说明：改码后用 CodeScene MCP 对改动文件做健康检查（`code_health_review` / `code_health_score`），提交前运行 `pre_commit_code_health_safeguard` 并通过后才结束。
