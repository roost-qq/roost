---
id: ADR-0007
title: ADR-0007 模块级 I/O 抽象契约（InputEnvelope / OutputIntent / OutputSink）
lang: zh-CN
type: adr
status: active
updated: 2027-01-01
tags: [adr, io, multimodal, contract, headroom]
summary: 定义模块级 InputEnvelope、OutputIntent 与 OutputSink 的架构决策，说明与 044 多模态 ChatMessage、046 files.store@1 FileRef、043 Markdown 内联的映射关系及 0.2 起的增量演进路径；本决策仅定义方向，不落地实现。
related: [ADR-0007-EN, ADR-0006, CONV-NAMING, CONV-BOUNDARIES, ROOST-PLAN-001]
---

# ADR-0007 模块级 I/O 抽象契约（InputEnvelope / OutputIntent / OutputSink）

本决策对应 [Roost 产品线规划](../plan/product-plan-v1.6.md) 中平台中立输入/输出扩展面与演进预留原则，运行时约束遵循 [ADR-0001](./0001-monorepo-and-kernel-contract.md)，媒体引用底座遵循 [ADR-0006](./0006-filestore.md)，命名与边界遵循 [CONV-NAMING](../conventions/naming.md) 与 [CONV-BOUNDARIES](../conventions/boundaries.md)。

## 背景

Roost 0.1 以聊天闭环验证内核链路：适配器归一化平台消息后以 `message.received` 投递统一 `Message`，智能体经 `ai.chat@1` 请求模型，再由来源适配器直发文本回复。规划已将定位升级为模块化、多平台、多模态智能体运行时，输入侧需覆盖语音、图像、文件、传感器读数与平台事件，输出侧需覆盖文本、语音、图像、动作、设备与 Webhook。若仅堆叠 `Message` 的 `segments` 或把平台协议直接引入内核，将造成模型请求层与模块通信层耦合、跨租户来源失守与不可控降级。

与此同时，三条独立演进已经就位：附件入站的多模态模型可见链路（044，在 `ChatMessage` 模型请求层扩展内容部分）、`files.store@1` 内容寻址文件底座（046，提供不透明 `FileRef`）、QQ 表情 Markdown 内联出站（043，以文本 Markdown sink 实例化结构化输出）。本决策收敛这三层经验，定义模块级 I/O 抽象，为后续演进预留契约边界，不在本决策中实现代码。

## 决策

### 1. 分层定位

1. **模块通信层（本 ADR）**：`InputEnvelope` 是模块间输入事件的平台中立信封，`OutputIntent` 是结构化输出请求，`OutputSink` 是具备能力声明与回执的投递实现。三者只表达「来源、模态、内容引用、信任级别、投递意图与结果」，不规定任何平台协议或模型线格式。
2. **模型请求层（044）**：`ChatMessage` 的多模态 `content` 部分面向模型提供方序列化（如文本段与图片 data URL），由智能体在构造请求时从 `InputEnvelope` 映射生成。两层独立演进：提供方格式变化不波及模块总线；同一 `InputEnvelope` 也可被非模型模块（工具、自动化、规则）消费。
3. **存储引用层（046）**：`files.store@1` 的 `FileRef` 是跨两层引用媒体字节的唯一载体，禁止在信封与意图中内嵌大二进制、原始签名 URL 或文件系统路径。
4. **事件与命名**：新增事件遵循 `<domain>.<past-tense-verb>`，拟为 `input.received`（携带 `InputEnvelope`）；输出回执事件拟为 `output.delivered`（携带 `DeliveryReceipt`）。服务契约在出现真实消费者后按 `<domain>.<name>@<major>` 增量定义，本决策不冻结 `io@1`。

### 2. InputEnvelope

统一输入事件的字段口径如下（字段为 camelCase，`timestamp` 为毫秒整数）：

| 字段 | 结构 | 约束与用途 |
|---|---|---|
| `modality` | 开放集合：`"text" \| "audio" \| "image" \| "file" \| "sensor" \| "event" \| (string & {})` | 与 `@roost/sdk` `MessageModality` / `MESSAGE_MODALITIES` 同源；未知值不得崩溃，按不支持情形显式降级或拒绝。 |
| `inputKind` | 开放集合：`"text" \| "asr-transcript" \| "ocr-text" \| "command" \| "sensor-reading" \| "platform-event" \| (string & {})` | 与 `MessageInputKind` 同源，标识模态内的精细分类；来自附件识别/转写的文本保留派生标记。 |
| `source` | `{ platform, botAccount, channel: { id, type }, sender: { id, role? }, device? }` | 结构化身份与来源；`botAccount` 映射 0.1 `Message.botId`；按 `platform + botAccount (+ channel/成员)` 过滤（R-008），禁止裸字符串拼接作安全键（R-006）。 |
| `timestamp` | `number`（epoch ms） | 入站事件发生时间，与 0.1 `Message.timestamp` 口径一致。 |
| `correlation` | `{ scopeId, threadId?, messageId? }` | `scopeId` 为 `session@1` 的结构化会话作用域标识，`threadId` 记录平台线程，`messageId` 记录平台消息 ID；用于回复定向、去重与回执关联。 |
| `trustLevel` | `"trusted" \| "privileged" \| "untrusted" \| "derived"` | 来源可信度分级：`trusted` 为已核验的授权来源，`privileged` 为所有者/管理员操作，`untrusted` 为普通外部输入，`derived` 为从附件文本提取、OCR、ASR 等派生内容；无法核验时默认 `untrusted`（fail-closed）。 |
| `content` | 有序内容部分数组（见下） | 文本段、附件 `FileRef` 引用、结构化读数与平台事件载荷；不内嵌二进制。 |
| `providerData?` | `ProviderData` 不透明字典 | 与 `sdk/src/modality.ts` 一致，承载适配器私有提示；内核与通用模块必须忽略未知条目。 |

`content` 的内容部分采用开放判别联合：`{ type: "text", text }`、`{ type: "file", ref: FileRef, kind?: FileKind, filename?, contentType?, caption? }`、`{ type: "reading", metric, value, unit? }`、`{ type: "event", name, payload }` 以及可扩展 `{ type: string, [key: string]: unknown }`。同一信封可含多个部分并保持原有顺序；`FileRef` 必须满足 `fil_` + 32 位小写十六进制的形式与 `files.store@1` 权限约束（R-010）。

**与 `Message` 的关系**：现行 `Message{ id, platform, botId, channel, sender, segments, timestamp }` 是 `modality: "text"`、`inputKind: "text"` 的子集：`id` → `correlation.messageId`，`platform`/`botId`/`channel`/`sender` → `source`，`segments` → `content`，`timestamp` → `timestamp`。`Message.segments` 中已预留的 `{ type: "image", url?, file? }` 在采用新信封时归一为 `FileRef` 引用，不改写 0.1 既有结构。`input.received` 与 `message.received` 在过渡期并存，详见第 6 节。

### 3. OutputIntent 与 OutputSink

`OutputIntent` 表达「要投递什么、投到哪里、以何种能力条件投递」：

| 字段 | 结构 | 约束与用途 |
|---|---|---|
| `id` | `string` | 意图唯一标识，用于回执关联与幂等去重。 |
| `kind` | 开放集合：`"text" \| "speech" \| "image" \| "action" \| "device" \| "webhook" \| (string & {})` | 输出形态；未知值不得静默丢弃，须返回 `unsupported`。 |
| `payload` | 按 `kind` 判别的结构化载荷 | `text` 可为纯文本或 Markdown 字符串；`image`/`audio`/`file` 必须以 `FileRef` 引用媒体（可附替代文本）；`action`/`device`/`webhook` 为受Schema校验的结构化数据。禁止 `FileRef` 与内联二进制混用。 |
| `target` | `{ platform, botAccount, channel, threadId?, replyToMessageId? }` | 默认从入站 `source` 与 `correlation` 派生，只回来源入口（R-008）；指向非来源入口须有显式授权策略与审计记录。 |
| `requirements` | `{ modalities?, markdown?, mediaUpload?, maxTextLen?, ... }` | 投递前置能力要求，由 sink 的 `capabilities` 协商判定。 |
| `policy` | `{ allowDegradation: boolean, fallbackKinds?: OutputIntentKind[] }` | 显式声明是否允许降级及允许的降级目标；缺省 `allowDegradation: false`（fail-closed）。 |

`OutputSink` 为输出端模块实现的投递抽象：`{ id, kind, capabilities, deliver(intent, ctx): Promise<DeliveryReceipt> }`。`capabilities` 由输出端按平台事实声明（兼容 `AdapterCapabilities` 的 `markdown`/`buttons`/`recall`/`edit`/`mediaUpload`/`maxTextLen`/`rateLimit`，并可扩展 `modalities`、`devices`、`webhooks`）；缺能力、越权目标或未授权降级一律显式拒绝，不猜测平台支持范围。

`DeliveryReceipt` 与 `deliveryStatus`：`{ intentId, sinkId, status: "delivered" \| "degraded" \| "unsupported" \| "denied" \| "failed", deliveredAt?, externalId?, degradedFrom?, reason? }`，经 `output.delivered` 事件或 Promise 返回。`reason` 只含脱敏分类码，不得泄漏签名 URL、密钥、正文或原始平台错误（R-009）。等待与取消有界，取消或 `dispose` 中止在途投递时不得假报 `delivered`。

**失败降级链**分为两类且必须显式区分：

- **声明式降级**：`policy.allowDegradation: true` 且 `fallbackKinds` 命中时，按声明顺序尝试次级 sink 或形态（如 `speech` → `text`、`image` → 文本占位），回执必须标记 `degraded` 与 `degradedFrom`，并记录可观测原因；绝不把降级伪装成 `delivered`。
- **禁止降级**：`allowDegradation: false` 时，`unsupported`/`denied`/`failed` 即终止，按正常失败语义处理，禁止自动重试为其他形态或剥离内容重发。043 的表情出站属此类（见第 4 节）。

### 4. 与已有实现的关系映射

| 既有演进 | 所属层次 | 与模块级 I/O 契约的映射 |
|---|---|---|
| 044 多模态模型可见（`ChatMessage` content part） | 模型请求层 | 智能体把 `InputEnvelope.content` 的文本段映射为模型文本部分，把 `FileRef` 或入站字节在边界内解析为提供方要求的图片/文件部分；附件文本提取与 OCR/ASR 结果标注 `trustLevel: "derived"`，作为不可信数据块与系统提示隔离；会话历史仅记录文本占位，不存二进制。044 的 `sdk/src/modality.ts` 预留与 `MessageModality`/`MessageInputKind` 是本 ADR 枚举的现有类型锚点。 |
| 046 `files.store@1` `FileRef` | 存储引用层 | `InputEnvelope.content` 的 `file` 部分与 `OutputIntent.payload` 的媒体引用统一使用不透明 `FileRef`（R-010）；入站附件由获取层校验 URL/魔数/配额后 `put` 入库再引用，出站 sink 经授权 `get` 解析字节；有 `usage` 钉住的文件在回合生命周期内不被 `sweep` 淘汰。 |
| 043 QQ 表情 Markdown 内联出站 | 输出端实例 | 首个真实 `OutputSink` 实例：`kind: "text"`（Markdown 载荷），由代码确定性生成单条 `msg_type=2` 内联 `![表情名 #20px #20px](可信 HTTPS 直链)`，经来源适配器文本/Markdown 通道投递；`requirements.markdown: true` 与 `adapter@1` `capabilities.markdown` 对齐；它不是 `kind: "image"` 也不经过本地素材或图床上传；直链发送失败按 `deliveryStatus: "failed"` 正常失败处理，禁止自动降级（对应 PM-0005）。 |

三层分工保证：044 可独立于模块总线演进模型 wire 格式；046 不感知事件与投递；043 证明现有文本/Markdown 通道已可承载结构化 `OutputIntent`，无需先行建设完整 sink 注册表。

### 5. 边界、信任与威胁模型

- **来源隔离（R-008）**：`InputEnvelope.source` 与 `OutputIntent.target` 必须结构化校验 `platform + botAccount (+ channel/成员)`；`input.received` 消费者不得绕过来源过滤向固定适配器广播；默认只回来源入口。
- **身份编码（R-006）**：`scopeId`、`messageId`、`threadId` 与 `source` 各字段按 `keys.ts` 结构化编码，不拼接裸字符串作权限键；未支持的模态或保留字段显式拒绝，不静默放行。
- **信任级别与提示注入**：`trustLevel` 只降不升；附件文本、OCR/ASR 与平台事件载荷属于 `untrusted`/`derived`，进入模型请求时必须包裹为不可信数据块；`privileged` 仅来自已认证身份。
- **脱敏与有界异步（R-009）**：回执、日志与错误一律脱敏；投递等待、降级重试与取消具备上界，`dispose` 可逆清理监听与在途句柄；失败回合不进入历史。
- **媒体权限（R-010）**：`FileRef` 解析受 scope/owner/kind 与隔离状态约束，读时哈希校验失败自动隔离，不把损坏字节伪装成有效输入或输出。

### 6. 演进路径

1. **0.1（当前基线）**：保持 `message.received`、`Message`、`session@1`、`adapter@1` 与 `ai.chat@1` 不变；`@roost/sdk` 的 `modality.ts` 提供类型级预留；044 在模型请求层落地多模态内容部分，046 提供 `FileRef` 底座，043 以 Markdown 内联验证文本 sink 实例。
2. **0.2（增量采用）**：适配器与入站链路在 `message.received` 之外增量发出 `input.received`（携带 `InputEnvelope`），既有消费者继续订阅旧事件，新消费者按能力迁移；`agent-command` 首先在内部产出 `OutputIntent`，其中 `kind: "text"` 直接交给来源适配器的文本/Markdown 发送路径并复用既有回执；不新增 sink 注册表或服务契约破坏性变更。
3. **0.3 及以后（按真实需求接入）**：随 TTS、图像生成、设备与 Webhook 模块成熟，逐项引入 `tts@1` 等能力声明与独立 sink 模块，按 `capabilities` 协商与 `policy` 声明启用降级链；媒体 `OutputIntent` 经 `FileRef` 传递；在出现跨模块真实消费者后再评估冻结 `io@1` 契约及 `input.received` 取代旧事件的退场时间点。

### 7. 明确不做

- 本决策不实现 `InputEnvelope`/`OutputIntent`/`OutputSink` 的 TypeScript 类型、SDK `io.ts`、适配器改造、sink 模块或 mock 示例。
- 不修改现有 `Message`、`session@1`、`adapter@1`、`ai.chat@1` 与 `files.store@1` 契约。
- 不规定具体平台的协议载荷、模型提供方的 wire 格式或媒体下载/转码实现；不把 043 的表情直链策略泛化为通用自动降级。

## 备选方案与否决理由

1. **直接扩展 `Message.segments` 承载全部模态、来源与信任信息**：否决。会破坏 0.1 向后兼容，迫使内核与全部适配器理解音频/传感器/事件载荷，且无法表达输出端能力协商与回执；改用独立 `InputEnvelope` 与 `OutputIntent`。
2. **把 044 的 `ChatMessage` 多模态内容部分作为模块总线契约**：否决。模型 wire 格式（如 `image_url` data URL）随提供方变化，且模型请求层无法表达 `correlation`、`trustLevel`、`target` 与非模型消费者语义；两层解耦后按需映射。
3. **在信封与意图中直接携带下载 URL 或 base64 字节**：否决。平台签名 URL 过期且把 SSRF/下载策略拖入总线，base64 造成重复存储与历史泄漏；统一以 `files.store@1` 的 `FileRef` 引用（同 ADR-0006 的否决理由）。
4. **沿用单一 `send(message)` 加适配器内置隐式降级**：否决。缺少能力协商与来源目标校验易触发跨平台误发（R-008），隐式降级已由 PM-0004/PM-0005 真机复盘证明不可接受；改为 `capabilities` + `policy` + `deliveryStatus` 显式语义。
5. **在 0.1/0.2 一次性冻结 `io@1` 并实现全套 sink 模块**：否决。违背「演进预留、不预先堆实现」原则；044/046/043 已分别验证三层边界，待真实消费者出现后再定稿契约更稳妥。
6. **来源或信任级别使用自由字符串与裸拼接键**：否决。易造成 `platform:id` 命名空间混淆与越权（R-006）；采用结构化 `source`、封闭 `trustLevel` 与 `keys.ts` 编码。
7. **投递回执强制同步等待全部 sink 完成**：否决。违反有界异步与可取消要求（R-009）；采用 Promise/事件回执并给等待设置明确上界。

## 开放问题

1. `input.received` 与 `message.received` 的并存窗口、双发去重键及旧事件退场版本，需在 0.2 适配器改造时按实测消费者清单确定。
2. `trustLevel` 的细分粒度与授权来源判定（例如群成员角色到 `privileged` 的映射）是否与 `session@1` 权限策略合并，留待权限专项设计。
3. `DeliveryReceipt` 的持久化与重放语义（是否进入审计账本、与被动回复配额如何对账）需在 sink 模块落地时确定。
4. `action`/`device`/`webhook` 载荷的 Schema 注册、权限模型与外发白名单，留待对应输出端 ADR。
5. `InputEnvelope` 中的流式音频/传感器读数如何背压与限时，需结合实际硬件桥能力评估。

## 影响

- 文档层面新增本 ADR 与规划 §2.2 的交叉引用，更新 `docs/index.json` 索引；不改动代码、依赖、版本号与 `rules/`。
- 后续实现任务可分别在 SDK 类型、适配器入站、`agent-command` 内部意图产出与独立 sink 模块上增量推进，互不阻塞；任何落地变更仍须遵守 R-006–R-010 与既有质量门禁。
