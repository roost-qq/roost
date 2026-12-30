<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-001 SPDX 头与许可标识

## 编号

R-001

## 来源

001 验收审计（`handoff-roost/001-adapter-qq-official/verdict.md`）、003 质量门禁任务（`handoff-roost/003-quality-gates/task.md`）与规划文档 §2.26。

## 规则描述

所有源文件必须在文件头携带 `// SPDX-License-Identifier: MPL-2.0`；含 shebang 的文件将该注释放置第 2 行。所有包的 `package.json` 与模块清单 `manifest.json` 的 `license` 字段必须为 `MPL-2.0`。Markdown 文档允许使用 `<!-- SPDX-License-Identifier: MPL-2.0 -->`：首行无 front-matter 时置于首行，首行为 front-matter 时置于 front-matter 结束标记之后。禁止省略、改写许可标识或使用双许可占位串。

## 对应门禁 / 测试

`check:spdx`（003 落地，并入 `pnpm check:gates` 与 CI）；新增文件在评审时人工核对。

## 生效版本

0.1.0（规则即刻生效；自动化门禁随 003 落地）。

## 状态

active

## 相关文档

`docs/conventions/naming.md` §5、`LICENSE`、`NOTICE`。
