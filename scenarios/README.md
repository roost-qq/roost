# Scenarios

场景测试目录。每个功能在 `scenarios/<module>/<slug>.scenario.yaml` 声明 `given` / `when` / `expect`，在沙箱中运行并与期望输出对比。

- 运行：`roost test:scenario [--dir scenarios] [--filter <id>] [--json]` 或 `pnpm test:scenario`。
- 场景文件为 YAML 子集（mapping、list、标量、多行 `|`、`#` 注释），由 `@roost/test-kit` 的零依赖解析器读取。
- `expect` 为唯一断言字段；`expect.replies` 逐条对比发送消息的段、频道与发送者，`expect.silent: true` 断言无发送。
- 回复计数区分逻辑回复与实际发送段数。
- 场景必须包含正常、边界、权限拒绝、故障降级、模块交互五类；`roost audit --tests`（`check:gates` 的 `tests-audit`）校验 YAML 断言非空、清单双向一致、五类齐全且每个模块至少有一条真实负向场景（`权限拒绝*`，`when` 非空且 `expect` 为 `silent:true` 或非空 `replies`）。
- `given.sendError` 可选 `"once"` | `"always"`，用于注入沙箱发送失败；YAML 子集不支持流式空列表 `[]`，`given.modules` 留空即表示不加载业务模块（仅加载 `adapter-sandbox`）。
- 详见规划文档 §2.23–§2.25。

## 场景清单

| id | 类别 | 文件 | 说明 |
|---|---|---|---|
| `SC-ADAPTER-QQ-001` | 正常 | `scenarios/adapter-qq-official/echo-private.scenario.yaml` | 私聊文本回显 |
| `SC-ADAPTER-QQ-002` | 正常 | `scenarios/adapter-qq-official/echo-group-at.scenario.yaml` | 群 @ 文本回显，校验 `channel.type: group` 与 `sender` |
| `SC-ADAPTER-QQ-003` | 边界 | `scenarios/adapter-qq-official/echo-boundary-empty.scenario.yaml` | 空内容回显 |
| `SC-ADAPTER-QQ-004` | 边界 | `scenarios/adapter-qq-official/echo-boundary-multiline.scenario.yaml` | 多行文本与两条回复顺序 |
| `SC-ADAPTER-QQ-005` | 权限拒绝/静默 | `scenarios/adapter-qq-official/echo-silent-no-handler.scenario.yaml` | 无处理模块时静默（占位；当前无权限模型，0.1 权限模型落地后替换为真实拒绝场景，R-003） |
| `SC-ADAPTER-QQ-006` | 故障降级 | `scenarios/adapter-qq-official/echo-degrade-send-error.scenario.yaml` | `given.sendError: once` 首次发送失败被吞掉，第二条正常回显 |
| `SC-ADAPTER-QQ-007` | 模块交互 | `scenarios/adapter-qq-official/echo-interaction-routing.scenario.yaml` | c2c 与 groupAt 交替的会话路由 |
| `SC-ADAPTER-QQ-008` | 权限拒绝/来源隔离 | `scenarios/adapter-qq-official/echo-negative-foreign-platform.scenario.yaml` | 非 `qq-official` 平台消息被 echo 忽略（真实负向来源隔离场景） |
