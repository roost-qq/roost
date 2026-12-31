## 变更说明

（说明改了什么、为什么）

## 检查清单

- [ ] `pnpm build`、`pnpm test`、`pnpm test:scenario`、`pnpm typecheck`、`pnpm check:gen`、`pnpm check:gates` 通过（与 CI 一致）
- [ ] 新增或修改行为有对应测试（场景与契约测试随功能提交）
- [ ] 生成物已由脚本重生成（`pnpm gen:codemap` / `pnpm gen:docs-index` / `pnpm gen:commands`）
- [ ] 中英文档同步（如涉及文档）
- [ ] 改动集 Code Health 无退化（CodeScene；提交前 `pre_commit_code_health_safeguard` 通过）
- [ ] 新文件带 SPDX 头（MPL-2.0）

> 分支保护必需检查：`test`、`CodeScene Code Health Review (main)`、`codecov/patch`（Codecov 上传步骤不阻塞 CI）。
