<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-004 QQ 官方表情语义规范化

## 编号

R-004

## 来源

复盘 `PM-0001`（001 交付与真机验证遗留；私聊回显将入站表情原始标记原样发回）、`PM-0003`（任务 032 · QQ 官方表情语义解析与原生出站，2026-12-31 交付；本地 Ollama 模型复述 `[face:1]` 占位并原样发到 QQ）与 `PM-0004`（任务 035 · 原生 `0x14` 在 PC QQ 显示豆腐块，改走官方富媒体图片表情出站，2026-12-31 交付；其后真机复测确认 `msg_type=7` 把表情拆成独立大图消息、UX 被否决）与 `PM-0005`（任务 043 · 表情出站改为 Markdown `msg_type=2` 内联小图直链，2027-01-01 交付）。

## 规则描述

QQ 官方平台的表情入站时表现为 `<faceType=...>` 原始文本串（例如 `<faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0=">`），并非独立的富媒体段。适配器归一化与上层渲染必须遵守以下语义与边界：

1. **faceType 语义分层**：`faceType=1` 为系统小黄脸，`faceId` 与协议码表同一 id 空间；`faceType=4/6`（表情包/超级表情）的 `faceId` 是另一 id 空间（可为 `"0"`），**禁止跨类型查表**（`faceId="0"` 不得误判为「惊讶」）。未知 `faceType` 给安全占位，不误用 faceType 数字当名称。
2. **ext 为权威名称**：`ext` 是 base64(JSON `{"text":"名称"}`) 的官方名称载荷，优先于按 id 查表；解码失败/超长（>512）/含控制字符、尖括号/方括号/`【】` 等标记保留分隔符、行/段分隔符（U+2028/U+2029）、双向文本控制符、零宽/不可见字符/非法 JSON/非字符串 text 一律拒绝取名且**不回显原始串**（系统表情与表情包名统一安全字符集策略，非法名降级为安全占位，防止残留 `]` 后缀或嵌套伪造系统表情标记）。
3. **协议码表**：系统小黄脸 `faceId↔名称` 表与别名表只存在于 `@roost/qq-face`（来源 NapCat 口径 + 本地入站样本校验，见该包 `table.ts` 头注释与许可归属），其他包不得内嵌 QQ 码表、`faceType` 语义或 `0x14` 编码。
4. **模型可见规范语法**：系统表情统一为 `【表情: 名称】`（全/半角冒号与空白容忍，支持别名），表情包统一为 `[表情包: 名称]`/`[表情包]`（仅上下文，不可发送）；禁止产生 `[face:<type>]` 旧占位；历史占位文本在适配器出站管线经 `@roost/face-markup` 的 `stripLegacyFacePlaceholders` 统一清除（归属：adapter 管线；如未来多平台复用可下沉为通用出站包装），测试锁定；`splitReply`/`truncateReply` 的切点同样不落在遗留 `[face:N]` 占位与原始 `<faceType=...>` 标记的可清洗区间内，agent-command 投递层跳过清洗后为空的分片（见第 7 条）。
5. **出站表情唯一路径：Markdown 内联小图直链（禁止 `0x14`，禁止富媒体拆条）**：`【表情: 名称】` **不得**编码为 `String.fromCharCode(0x14, faceId)`（PC QQ 不识别，2026-11-22 真机结论），也**不得**经 `/files` 上传后以 `msg_type=7` 独立大图发送（035 真机 UX 否决）。由 `@roost/qq-face` 的 `planFaceOutbound` 规划为有序文本/表情片段（规范标记、别名、全/半角冒号与空白容忍；未知名称、表情包、半截标记、裸 `【表情】`、遗留 `[face:N]` 与原始 `<faceType=...>` 清洗；控制字符/孤立代理项安全），代码确定性渲染为**单条** `msg_type=2` Markdown 消息：文本段经 markdown 转义（`[`/`]`/`(`/`)`/`<`/`>` 全角替换，模型文本不得形成任何图片/链接/HTML 语法），表情段内联为 `![<规范名> #<N>px #<N>px](https://koishi.js.org/QFace/assets/qq_emoji/<faceId>/png/<faceId>.png)`（URL 仅由固定可信域名 + 校验后的数字 `faceId` 拼接，**禁止**模型文本或外部输入提供 URL/域名；默认 20px、主人 2027-01-01 真机拍板，`ROOST_QQ_FACE_IMAGE_SIZE` 8–32 可调，非法值 002 拒绝）。运行时**不下载、不缓存、不读写任何本地表情图片**，不打包/预置表情素材，不调用 QFace/QQ 图床/`/files`；图片由 QQ 平台自行转存渲染（qq.com 后台消息 URL 配置白名单无需适配）。长文本按 `maxTextLen` 安全截断且不切断内联图片语法。出站任何路径都不得产生 `0x14` 或字面 `【表情`/`[face:`/`<faceType`；`decodeFaceChars` 仅用于读取历史日志。
6. **无自动降级**：Markdown 发送失败按正常发送失败处理（错误可读、脱敏、既有失败语义，不自动重试为富媒体、不剥离文本重发、不静默成功）；`ROOST_QQ_FACE_IMAGES=off` 是用户显式关闭表情出站（剥离全部表情标记为纯文本、无 markdown 图、除 QQ API 外不发任何请求），不是自动降级；`markdownSafe` 通道同样只剥离不发图。不支持原生表情的平台按其 codec 契约降级，核心（agent-core/agent-command/echo）只依赖平台中立契约（`@roost/sdk` FaceCodec、`@roost/face-markup`），不得引用平台实现。
7. **截断、配额与空消息**：分片/截断不得切开 `【表情: ...】` 标记、遗留 `[face:N]` 占位与原始 `<faceType=...>` 标记；**含表情的回复占且仅占 1 次被动回复**（群内每条 `msg_id` 最多 5 次、按消息接收时间窗口，**自动回复与显式 `reply` 共享同一额度与窗口**），同条消息内多个表情只递增一次 `msg_seq`；显式目标未被跟踪/过期/额度耗尽时安全失败（不带被动标识的主动发送，绝不静默重建状态或重置 `msg_seq`；缓存淘汰烧录序号水位防重复）；清洗后内容为空（含仅表情包/遗留占位/原始标记）的消息不得作为空消息发送（agent-command 投递层跳过、适配器发送层拒绝空消息）。

新增其他平台的富媒体与表情字段时，同样须在适配器边界按其 codec 完成规范化与降级，不得依赖应用层逐处处理。

## 对应门禁 / 测试

适配器边界表情语义解析（含 ext 恶意输入矩阵）、`planFaceOutbound` 规划与清洗、markdown 内联渲染与注入转义、尺寸配置 002 拒绝与边界、禁止 `0x14`/字面标记、无本地素材/无网络断言（fetch/fs 未被表情路径调用）、无降级（发送失败不重发）、配额单槽占用与 002/路径拒绝已随实现落地（`packages/qq-face`、`packages/qq-media`、adapter/runtime/agent-command/echo 单测与 qq-adapter-flow 端到端集成、第二平台假 codec 扩展测试）；分片标记保护由 agent-core `splitReply`/`truncateReply` 测试锁定；PC 端与手机端真机 Markdown 内联小图冒烟由主人 2027-01-01 spike 确认（20px），合并后正式复测。

## 生效版本

0.1.0（立即生效；035 移除 `0x14` 出站；043 进一步移除富媒体上传/本地素材/自动降级，改为 Markdown `msg_type=2` 内联小图直链、默认 20px，真机 spike 已由主人确认）。

## 状态

active

## 相关文档

`docs/postmortems/0001-qq-echo-legacy-gaps.md`、`docs/postmortems/0003-face-placeholder-leak.md`、`docs/postmortems/0004-native-face-pc-unusable.md`、`docs/postmortems/0005-qq-face-markdown-inline.md`、`docs/adr/0002-official-qq-adapter.md`、`docs/conventions/boundaries.md`、`scenarios/README.md`。
