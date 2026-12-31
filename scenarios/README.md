# Scenarios

场景测试目录。每个功能在 `scenarios/<module>/<slug>.scenario.yaml` 声明 `given` / `when` / `expect`，在沙箱中运行并与期望输出对比。

- 运行：`roost test:scenario [--dir scenarios] [--filter <id>] [--json]` 或 `pnpm test:scenario`。
- 场景文件为 YAML 子集（mapping、list、标量、多行 `|`、`#` 注释），由 `@roost/scenario-core` 的零依赖解析器读取（`@roost/test-kit` 原样再导出同名符号）。非空数组须写成块列表（`- item` 或 `- key: value` 续行与键对齐），流式写法仅特殊支持 `[]` 与 `{}`。
- `expect` 为唯一断言字段；`expect.replies` 逐条对比发送消息的段、频道与发送者（对象字段为子集匹配，数组长度须一致），`expect.silent: true` 断言无发送。负向零发送场景必须同时具备目标平台/账号的可发送服务（记录发送调用）与外部或伪造输入，确保撤掉来源/权限检查时因误发必然失败，避免「没有发送面」造成的假通过（R-003）。
- 回复计数区分逻辑回复与实际发送段数。
- 场景必须包含正常、边界、权限拒绝、故障降级、模块交互五类；`roost audit --tests`（`check:gates` 的 `tests-audit`）校验 YAML 断言非空、清单双向一致、五类齐全且每个模块至少有一条真实负向场景（`权限拒绝*`，`when` 非空且 `expect` 为 `silent:true` 或非空 `replies`）。
- `given.sendError` 可选 `"once"` | `"always"`，用于注入沙箱发送失败；`given.modules` 省略或写 `modules: []` 均表示不加载业务模块（仅加载 `adapter-sandbox`）。`given.modules` 条目支持字符串 `"name"` 或对象 `{ module: <名称>, config: <配置> }`（亦接受 `name` 代替 `module`），`config` 原样透传给模块工厂且运行器不修改原对象；拒绝数组/非普通对象作为顶层 `config`、循环引用、超深嵌套与 `__proto__` 键。当宿主存在 `agent@1` 且提供 `whenIdle()` 时，运行器在每条 `when` 消息后额外等待会话回合排空，保证多轮消息严格按序完成。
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
| `SC-ADAPTER-QQ-008` | 权限拒绝/来源隔离 | `scenarios/adapter-qq-official/echo-negative-foreign-platform.scenario.yaml` | 外平台输入 + 目标 `qq-official` 可发送服务同时注册，echo 零发送（真实负向来源隔离场景；撤掉来源检查必失败） |
| `SC-AGENT-001` | 正常 | `scenarios/agent-command/normal-private-chat.scenario.yaml` | 私聊直通触发伪模型，回复指定文本到来源私聊频道 |
| `SC-AGENT-002` | 边界 | `scenarios/agent-command/boundary-group-unmentioned.scenario.yaml` | 默认 `groupPassthrough: mention` 下群消息未提及不触发（静默），同场景后续私聊直通产生唯一回复 |
| `SC-AGENT-003` | 权限拒绝/黑名单 | `scenarios/agent-command/permission-blacklist-and-off.scenario.yaml` | 非 owner 群 `/off` 返回真实拒绝文案、黑名单私聊静默、显式 `platform:id` owner 执行 `/off` 成功 |
| `SC-AGENT-004` | 故障降级 | `scenarios/agent-command/degrade-model-error.scenario.yaml` | 伪模型脚本首条抛错返回默认 `errorReply`，第二条恢复正常回复且不中断进程 |
| `SC-AGENT-005` | 模块交互 | `scenarios/agent-command/interaction-session-reset.scenario.yaml` | 伪模型+内存会话+agent 管线协作：多轮回复顺序、私聊本人 `/reset` 确认与重置后继续对话 |

## `agent-command` 场景配置

在 `given.modules` 使用 `{ module: agent-command, config: ... }`（模块表同时提供可选别名 `agent`）。运行器固定先加载 `adapter-sandbox`（平台取 `given.platform`，默认 `qq-official`；机器人账户 `appId` 取 `given.appId`，默认 `test-app`），沙箱适配器 `bot.id === appId === message.botId`，因此 `agent-command` 的账户核验通过且回复只回到来源平台与频道。当 `given.platform` 非 `qq-official` 时，该模块还额外注册目标 `adapter.qq-official@1` 与能力服务（指向同一发送记录器，不覆盖已有服务，dispose 时一并清理），为 `SC-ADAPTER-QQ-008` 提供真实可发送面。

模块 `config` 仅接受三个顶层键：`llm`（伪模型）、`session`（内存会话默认窗口）、`agent`（真实 `agentCommandModule` 配置安全子集）；整个 `config` 键可省略，但提供时必须为 mapping（显式 `config: null` 或数组/标量会拒绝），未知顶层键显式报错。

### `llm`（伪 `ai.chat@1`）

- `llm.script`：单对象或数组，数组元素按顺序消费（`chat` 与 `chatStream` 共享同一消费队列）。条目字段：
  - `content`（字符串，可选）：模型回复正文；未给时若提供 `streamChunks` 则取其拼接，否则为 `""`。
  - `error`（YAML 写字符串；程序化调用亦支持 Error，可选）：抛出错误；`chat` 直接抛出。`chatStream` 中若未给 `streamChunks` 则立即抛出（不回调任何 delta）；若同时给了 `streamChunks`，先逐块回调这些分片再抛错（模拟流式中途失败）。
  - `finishReason`（字符串，可选，默认 `"stop"`）、`model`（字符串，可选）：透传到 `ChatResponse`。
  - `streamChunks`（字符串数组，可选）：流式模式按数组顺序逐块调用 `onDelta`；非流式 `chat` 直接返回拼接/显式 `content`。若提供 `llm.chunkSize`（正整数）且未给 `streamChunks`，`chatStream` 按该长度切分 `content`。
- `llm.exhausted`（`"throw"` | `"empty"`，默认 `"throw"`）：脚本耗尽后的行为。默认抛 `scripted-ai: script exhausted ...`，`agent-command` 捕获后返回 `agent.errorReply`（默认「抱歉，模型调用失败，请稍后再试。」）；显式设为 `"empty"` 时返回空内容响应，`agent-command` 按空模型回复策略丢弃该回合（不发送任何消息）。绝不会在耗尽时伪造真实模型输出。
- `llm` 可整体省略（脚本视为 `[]`）：仅命令、权限拒绝、静默类场景无需配置；若触发模型则按耗尽策略处理。
- 不支持 `apiKey`、`baseUrl` 等凭据或网络字段（未知 `llm.*` 字段一律拒绝），伪模型不发起任何网络请求。支持注入 `request.signal` 中止（已中止或分片间中止抛 `AbortError`）。

### `session`（内存 `session@1`）

- 可选字段 `maxMessages` / `maxChars`（非负整数），作为内存会话默认窗口预算；`agent.maxMessages` / `agent.maxChars`（默认 40 / 8000）在每次读取历史时与之取较小值（`mergeBudget`）。
- 窗口裁剪与 `session-builtin` 一致：先按 `limit` 截尾（场景内由 agent 发起时不传 `limit`），`system` 角色在 `includeSystem !== false` 时保留在头部且不占消息数/字符预算，非系统消息从最新向前保留（预算为正时最新一条非系统消息始终保留），`maxMessages` 或 `maxChars` 为 0 时只返回保留的 system 项。
- 按 `scope` 串行执行 `append`/`reset`，批量 `append` 先整批校验与深拷贝再提交（失败整批回滚）；`reset` 清空该作用域消息并累加 `resetCount`（对已存在或新作用域均建立行，序号从 1 重新计数）；`scopes()` 返回已建立行的作用域排序列表；关闭后所有读写/统计方法抛出 `memory-session: service is closed`。与 SQLite 版差异：纯内存、不跨场景持久化、无 SQL 事务/冷启动语义、使用确定性递增 id。
- 作用域由真实 `resolveMessageScope` 决定：默认私聊 `per-channel-peer`（按发送者隔离），群聊 `group-shared`（按群隔离）；同一作用域内串行处理。命令与失败的模型回合不进入会话历史，成功回合在发送成功后写入 `user` + `assistant` 两条记录。

### `agent`（`agentCommandConfig` 安全子集与权限默认）

- 允许的真实配置字段：`access`（`owners`/`admins`/`whitelist`/`blacklist`，列表项 `users`/`groups`）、`trigger`（`prefixes`/`mention`/`keywords`/`privateDirect`/`groupPassthrough`/`mentionPlatforms`）、`output`（`format`/`maxTextLen`/`quote`/`minIntervalMs`/`maxReplyChars`）、`systemPrompt`、`maxMessages`、`maxChars`、`model`、`stream`、`emptyReply`、`errorReply`、`allowSelfReset`、`groupDefaultEnabled`、`namespace`、`scopePolicy`、`aiService`、`sessionService`、`adapterService`、`capabilitiesService`。
- 字段值由真实 `resolveConfig` 校验并抛 `agent-command: ...` 可读错误；未知字段（包括不存在的 `agent.message`，回复文案字段为 `emptyReply`/`errorReply`/`systemPrompt`）与嵌套未知字段显式拒绝，不静默忽略。
- 工厂强制接管的生命周期/敏感钩子不可配置（显式设置即拒绝）：`logger`（省略，工厂用无日志输出的静默 sink，不输出消息正文或伪模型错误详情）、`secrets`（固定 `[]`）、`now`（场景虚拟时钟）、`sleep`（无实时等待的立即返回函数，避免墙钟挂起）、`uuid`（每场景独立的 `sc-agent-N` 递增序号）。
- **权限默认**：不自动授予任何 owner/admin（`access.owners`/`access.admins` 为空数组）。默认权限效果：
  - `/help` 所有人可用（私聊与群聊均可）。
  - 私聊 `/reset`（或 `/new`）默认可由本人执行（真实 `allowSelfReset` 默认 `true`）；群聊 `/reset` 仅 owner/admin。
  - `/status`、`/on`、`/off` 与群聊 `/reset` 仅显式配置的 `access.owners` / `access.admins` 可执行，否则返回真实拒绝文案（如 `/off`：「无权限：仅所有者或管理员可切换群开关。」）。
  - `platform:id` 仅匹配该平台下的该 id（如 `qq-official:owner1` 不匹配其他平台的 `owner1`）；无冒号纯 id 按既有权限语义匹配任意平台的同名 id。黑名单优先于一切（含 owner）。
  - 无 `storage.kv@1` 时群开关按真实实现降级到内存存储，默认开启（`groupDefaultEnabled: true`）；owner/admin 执行 `/off` 后该群普通对话被忽略，`/on` 重新开启（命令不受群开关拦截）。
- **触发默认**：`privateDirect: true`（私聊直通）、`groupPassthrough: "mention"`、`mentionPlatforms: ["qq-official"]`、`prefixes: ["!"]`、`mention: true`、`stream: false`。注意沙箱 `groupAt` 事件只构造文本段、不自动附带 `mention` 段，但 `qq-official` 在 `mentionPlatforms` 中属于隐式提及平台；若要在 `qq-official` 群场景验证「未 @ 不触发」分支，设置 `trigger.mentionPlatforms: []`（此时显式 `mention` 段仍按 `mention: true` 生效）。非 `qq-official` 平台群消息若未配置到 `mentionPlatforms` 则天然需要显式 mention 段或前缀/关键词/直通配置。
