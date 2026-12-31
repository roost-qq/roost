<!-- SPDX-License-Identifier: MPL-2.0 -->

# 规则库

规则库（规则即代码）。每条规则包含编号、来源（复盘编号或任务/审计）、规则描述、对应门禁或测试、生效版本与状态。规则条目按中英配对维护，英文索引见 `rules/README.en.md`。

- 规则变更须经评审（CODEOWNERS）；过时规则按季度复核降级或移除。
- 每条规则须可执行或可检查，禁止只写口号；新增规则须有复盘或审计来源。
- 详见规划文档 §2.26 与复盘 `docs/postmortems/0001-qq-echo-legacy-gaps.md`（R-001–R-005）、`docs/postmortems/0002-first-review-p1-postmortem.md`（R-006–R-009）。

## 规则索引

| 编号 | slug | 规则一句话 | 对应门禁 / 测试 | 状态 |
|---|---|---|---|---|
| R-001 | `spdx-and-license` | 源文件带 `// SPDX-License-Identifier: MPL-2.0`（shebang 文件第 2 行），包与 manifest `license` 为 `MPL-2.0`。 | `check:spdx`（并入 `check:gates`） | active |
| R-002 | `naming` | 包名、模块名、服务契约、事件与错误码遵循 `docs/conventions/naming.md`，禁止冒号服务名与默认导出。 | 代码评审 + 后续 lint | active |
| R-003 | `scenario-coverage` | 功能完成须附正常、边界、权限拒绝、故障降级、模块交互五类场景 YAML，`expect` 必填且须含跨租户/故障注入/跨模块负向路径；负向零发送场景须同时具备目标可发送面与外部输入（撤掉检查必失败）；`roost audit --tests` 必须落地并接入 `check:gates`。 | `roost audit --tests`（已落地为 `check:gates` 的 `tests-audit`，见 PM-0002）+ 改坏实证 | active |
| R-004 | `qq-face-text` | QQ 官方表情入站为 `<faceType=...>` 原始文本串，渲染与出站前须统一处理，禁止原样透传；出站禁止 `0x14`，系统表情走富媒体图片并安全降级。 | 单测/端到端 + 真机冒烟待复测 | active |
| R-005 | `coverage-source` | 覆盖率按 TS 源（`packages/*/src/*.ts`）统计，禁止只统计 `dist/*.js`。 | `check:gates` + Codecov patch | active |
| R-006 | `fail-closed-boundaries` | 身份（限定 `platform:id` 与无冒号纯 id 分离）、复合键编码、未支持配置/保留字段显式拒绝、安全控制 fail-closed（写后确认、读异常拒绝）。 | 代码评审 + 负向测试（lint/校验后续落地） | active |
| R-007 | `atomic-module-lifecycle` | 模块安装/生命周期原子化：任一步失败逆序回滚，不留监听/服务/定时器；内核 `apply` 失败自动执行 disposer。 | 失败注入测试 + 内核机制任务 | active |
| R-008 | `cross-tenant-origin-isolation` | 事件模块按 `platform + botAccount(+channel/成员)` 过滤来源；多机器人按账户选适配器并核验；回复只回来源入口。 | 多平台/多账户负向测试 + 场景（test-kit 夹具后续） | active |
| R-009 | `redaction-and-bounded-async` | 脱敏覆盖密钥/认证头与全部错误表面（含 cause/statusText/流内错误/回调/日志）；等待与清理可取消或有界；失败回合不入历史。 | 故障注入/病态流/脱敏断言测试 | active |
| R-010 | `file-storage` | blob 只写一次且原子无覆盖落位、读时哈希校验与隔离拉黑防重放；保留挂在 usage 上（有 usage 不淘汰）、逐 kind TTL/配额；路径/符号链接/MIME 魔数与权限 scope/owner/refKind 边界；未支持保留字段显式 002 拒绝。 | `check:gates`（L1/规模/docs）+ 负向测试与改坏实证 | active |

## 配对文件

| 中文 | English |
|---|---|
| `rules/R-001-spdx-and-license.md` | `rules/R-001-spdx-and-license.en.md` |
| `rules/R-002-naming.md` | `rules/R-002-naming.en.md` |
| `rules/R-003-scenario-coverage.md` | `rules/R-003-scenario-coverage.en.md` |
| `rules/R-004-qq-face-text.md` | `rules/R-004-qq-face-text.en.md` |
| `rules/R-005-coverage-source.md` | `rules/R-005-coverage-source.en.md` |
| `rules/R-006-fail-closed-boundaries.md` | `rules/R-006-fail-closed-boundaries.en.md` |
| `rules/R-007-atomic-module-lifecycle.md` | `rules/R-007-atomic-module-lifecycle.en.md` |
| `rules/R-008-cross-tenant-origin-isolation.md` | `rules/R-008-cross-tenant-origin-isolation.en.md` |
| `rules/R-009-redaction-and-bounded-async.md` | `rules/R-009-redaction-and-bounded-async.en.md` |
| `rules/R-010-file-storage.md` | `rules/R-010-file-storage.en.md` |

> 边界细则与负向测试清单见 `docs/conventions/boundaries.md`（中英配对）；来源复盘 `docs/postmortems/0002-first-review-p1-postmortem.md`。
