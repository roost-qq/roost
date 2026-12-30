# Scenarios

场景测试目录。每个功能在 `scenarios/<module>/<slug>.scenario.yaml` 声明 `given` / `when` / `expect`，在沙箱中运行并与期望输出对比。

- 运行：`roost test:scenario [--dir scenarios] [--filter <id>] [--json]` 或 `pnpm test:scenario`。
- 场景文件为 YAML 子集（mapping、list、标量、多行 `|`、`#` 注释），由 `@roost/test-kit` 的零依赖解析器读取。
- `expect` 为唯一断言字段；`expect.replies` 逐条对比发送消息的段、频道与发送者，`expect.silent: true` 断言无发送。
- 回复计数区分逻辑回复与实际发送段数。
- 场景必须包含正常、边界、权限拒绝、故障降级、模块交互五类。
- 详见规划文档 §2.23–§2.25。
