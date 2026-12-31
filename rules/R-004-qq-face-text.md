<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-004 QQ 官方表情语义规范化

## 编号

R-004

## 来源

复盘 `PM-0001`（001 交付与真机验证遗留；私聊回显将入站表情原始标记原样发回）、`PM-0003`（任务 032 · QQ 官方表情语义解析与原生出站，2026-12-31 交付；本地 Ollama 模型复述 `[face:1]` 占位并原样发到 QQ）与 `PM-0004`（任务 035 · 原生 `0x14` 在 PC QQ 显示豆腐块，改走官方富媒体图片表情出站，2026-12-31 交付）。

## 规则描述

QQ 官方平台的表情入站时表现为 `<faceType=...>` 原始文本串（例如 `<faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0=">`），并非独立的富媒体段。适配器归一化与上层渲染必须遵守以下语义与边界：

1. **faceType 语义分层**：`faceType=1` 为系统小黄脸，`faceId` 与协议码表同一 id 空间；`faceType=4/6`（表情包/超级表情）的 `faceId` 是另一 id 空间（可为 `"0"`），**禁止跨类型查表**（`faceId="0"` 不得误判为「惊讶」）。未知 `faceType` 给安全占位，不误用 faceType 数字当名称。
2. **ext 为权威名称**：`ext` 是 base64(JSON `{"text":"名称"}`) 的官方名称载荷，优先于按 id 查表；解码失败/超长（>512）/含控制字符、尖括号/方括号/`【】` 等标记保留分隔符、行/段分隔符（U+2028/U+2029）、双向文本控制符、零宽/不可见字符/非法 JSON/非字符串 text 一律拒绝取名且**不回显原始串**（系统表情与表情包名统一安全字符集策略，非法名降级为安全占位，防止残留 `]` 后缀或嵌套伪造系统表情标记）。
3. **协议码表**：系统小黄脸 `faceId↔名称` 表与别名表只存在于 `@roost/qq-face`（来源 NapCat 口径 + 本地入站样本校验，见该包 `table.ts` 头注释与许可归属），其他包不得内嵌 QQ 码表、`faceType` 语义或 `0x14` 编码。
4. **模型可见规范语法**：系统表情统一为 `【表情: 名称】`（全/半角冒号与空白容忍，支持别名），表情包统一为 `[表情包: 名称]`/`[表情包]`（仅上下文，不可发送）；禁止产生 `[face:<type>]` 旧占位；历史占位文本在适配器出站管线经 `@roost/face-markup` 的 `stripLegacyFacePlaceholders` 统一清除（归属：adapter 管线；如未来多平台复用可下沉为通用出站包装），测试锁定；`splitReply`/`truncateReply` 的切点同样不落在遗留 `[face:N]` 占位与原始 `<faceType=...>` 标记的可清洗区间内，agent-command 投递层跳过清洗后为空的分片（见第 7 条）。
5. **出站图片表情（禁止 `0x14`）**：`【表情: 名称】` **不得**再编码为 `String.fromCharCode(0x14, faceId)`（PC QQ 不识别，2026-11-22 真机结论）；由 `@roost/qq-face` 的 `planFaceOutbound` 规划为有序文本/表情片段（规范标记、别名、全/半角冒号与空白容忍；未知名称、表情包、半截标记、裸 `【表情】`、遗留 `[face:N]` 与原始 `<faceType=...>` 清洗；控制字符/孤立代理项安全），adapter 经 `@roost/qq-media` 把系统表情作为 QQ 官方富媒体图片发送：`/files` 上传（`file_type=1`、`file_data` base64、`file_name`、`srv_send_msg=false`，按内容哈希有界缓存并按返回 `ttl` 过期）后发送 `msg_type=7`（`media:{file_info}`、`content:" "`）。图片素材按需获取（本地 `ROOST_QQ_FACE_IMAGE_DIR` 覆盖 → `dataDir` 缓存 → 白名单 https 下载，超时/大小/尺寸/PNG-JPEG 魔数与 content-type/重定向域名校验，失败负缓存），**不得把腾讯表情图二进制随仓库或发布物分发**。出站任何路径都不得产生 `0x14` 或字面 `【表情`/`[face:`/`<faceType`；`decodeFaceChars` 仅用于读取历史日志。
6. **能力降级**：`markdownSafe` 通道与 `ROOST_QQ_FACE_IMAGES=off` 只剥离表情标记、不注入控制字符、不发图片；图片不可用/下载超时/非图片/超限、上传失败或畸形响应、图片发送失败一律降级为剥离表情标记的纯文本（相邻文本合并，不丢正文，不重试风暴，错误摘要脱敏）；关闭图片出站后除 QQ API 外不发任何网络请求。不支持原生表情的平台按其 codec 契约降级，核心（agent-core/agent-command/echo）只依赖平台中立契约（`@roost/sdk` FaceCodec、`@roost/face-markup`），不得引用平台实现。
7. **截断、配额与空消息**：分片/截断不得切开 `【表情: ...】` 标记、遗留 `[face:N]` 占位与原始 `<faceType=...>` 标记；单条被动回复（群内每条 `msg_id` 最多 5 次、按消息接收时间 5 分钟窗口，**自动回复与显式 `reply` 共享同一额度与窗口**）内文本与图片按文档顺序分条发送，图片消息同样消耗配额并递增 `msg_seq`；显式目标未被跟踪/过期/额度耗尽时安全失败（不带被动标识的主动发送，绝不静默重建状态或重置 `msg_seq`；缓存淘汰烧录序号水位防重复）；超配额时优先保留文本、按剩余配额裁剪图片，配额耗尽降级为主动文本；清洗后内容为空（含纯表情但无可用图片、仅含遗留占位/原始标记）的消息不得作为空消息发送（agent-command 投递层跳过、适配器发送层拒绝空消息）。

新增其他平台的富媒体与表情字段时，同样须在适配器边界按其 codec 完成规范化与降级，不得依赖应用层逐处处理。

## 对应门禁 / 测试

适配器边界表情语义解析（含 ext 恶意输入矩阵）、`planFaceOutbound` 规划与清洗、禁止 `0x14`/字面标记、图片下载/上传/缓存/降级/配额/路径安全已随实现落地（`packages/qq-face`、`packages/qq-media`、adapter/runtime/agent-command/echo 单测与 qq-adapter-flow 端到端集成、第二平台假 codec 扩展测试）；分片标记保护由 agent-core `splitReply`/`truncateReply` 测试锁定；PC 端与手机端真机图片表情回显冒烟待合并后由维护者复测。

## 生效版本

0.1.0（立即生效；035 移除 `0x14` 出站并改为媒体图片+安全降级，真机冒烟待复测）。

## 状态

active

## 相关文档

`docs/postmortems/0001-qq-echo-legacy-gaps.md`、`docs/postmortems/0003-face-placeholder-leak.md`、`docs/postmortems/0004-native-face-pc-unusable.md`、`docs/adr/0002-official-qq-adapter.md`、`docs/conventions/boundaries.md`、`scenarios/README.md`。
