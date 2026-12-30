<!-- SPDX-License-Identifier: MPL-2.0 -->

# 规则库

规则库（规则即代码）。每条规则包含编号、来源（复盘编号或任务/审计）、规则描述、对应门禁或测试、生效版本与状态。规则条目按中英配对维护，英文索引见 `rules/README.en.md`。

- 规则变更须经评审（CODEOWNERS）；过时规则按季度复核降级或移除。
- 每条规则须可执行或可检查，禁止只写口号；新增规则须有复盘或审计来源。
- 详见规划文档 §2.26 与复盘 `docs/postmortems/0001-qq-echo-legacy-gaps.md`。

## 规则索引

| 编号 | slug | 规则一句话 | 对应门禁 / 测试 | 状态 |
|---|---|---|---|---|
| R-001 | `spdx-and-license` | 源文件带 `// SPDX-License-Identifier: MPL-2.0`（shebang 文件第 2 行），包与 manifest `license` 为 `MPL-2.0`。 | `check:spdx`（003 落地，并入 `check:gates`） | active |
| R-002 | `naming` | 包名、模块名、服务契约、事件与错误码遵循 `docs/conventions/naming.md`，禁止冒号服务名与默认导出。 | 代码评审 + 后续 lint | active |
| R-003 | `scenario-coverage` | 功能完成须附正常、边界、权限拒绝、故障降级、模块交互五类场景 YAML，`expect` 必填。 | `roost audit --tests`（待落地） | active |
| R-004 | `qq-face-text` | QQ 官方表情入站为 `<faceType=...>` 原始文本串，渲染与出站前须统一处理，禁止原样透传。 | 待补场景（006） | active |
| R-005 | `coverage-source` | 覆盖率按 TS 源（`packages/*/src/*.ts`）统计，禁止只统计 `dist/*.js`。 | `check:gates` + Codecov patch（003 落地） | active |

## 配对文件

| 中文 | English |
|---|---|
| `rules/R-001-spdx-and-license.md` | `rules/R-001-spdx-and-license.en.md` |
| `rules/R-002-naming.md` | `rules/R-002-naming.en.md` |
| `rules/R-003-scenario-coverage.md` | `rules/R-003-scenario-coverage.en.md` |
| `rules/R-004-qq-face-text.md` | `rules/R-004-qq-face-text.en.md` |
| `rules/R-005-coverage-source.md` | `rules/R-005-coverage-source.en.md` |
