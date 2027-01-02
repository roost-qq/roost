# Contributing

感谢参与 Roost。English: [CONTRIBUTING.en.md](CONTRIBUTING.en.md)。

## 开发流程

1. 安装 Node ≥ 24（LTS）与 pnpm。
2. `pnpm install && pnpm build && pnpm test && pnpm test:scenario && pnpm typecheck && pnpm check:gen && pnpm check:gates`（与 CI 检查项一致）。
3. 从 `main` 开分支：`feat/<topic>`、`fix/<topic>`、`docs/<topic>`。
4. 提交信息使用 Conventional Commits（英文，如 `feat(kernel): add service injection`）。
5. 发起合并请求并填写检查清单；分支保护必需检查为 `test`、`CodeScene Code Health Review (main)` 与 `codecov/patch`。

## 合并请求检查清单

- [ ] `pnpm build`、`pnpm test`、`pnpm test:scenario`、`pnpm typecheck`、`pnpm check:gen`、`pnpm check:gates` 通过
- [ ] 新增或修改行为有对应测试（场景与契约测试随功能提交）
- [ ] 生成物已通过脚本重生成，无手改
- [ ] 中英文档同步（如涉及文档）
- [ ] 新文件带 SPDX 头；依赖与许可符合许可合规约定（见规划 §2.17 与 `docs/conventions/`）
- [ ] 遵循[运行时与生命周期约定](docs/conventions/runtime-lifecycle.md)与[错误与可观测性约定](docs/conventions/observability-errors.md)：超预算时拆分/抽取公共 L1 库或契约叶子包，不放宽冻结预算；外部副作用未知不得报为未执行，错误/日志保持脱敏

## 许可

贡献代码按 MPL-2.0 发布；提交即表示有权按该许可贡献。
