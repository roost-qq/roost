---
id: PKG-ADAPTER-LOCAL
title: "@roost/adapter-local 本地进程内平台适配器"
lang: zh-CN
type: readme
status: active
updated: 2026-12-31
tags: [adapter, local, platform]
summary: 进程内本地平台适配器（platform local，kind adapter）：本地入站注入 message.received、出站 onSend 订阅投递、能力与就绪/关闭管理，无网络无定时器。
related: [PKG-ADAPTER-LOCAL-EN, PKG-RUNTIME, PKG-UI-CLI]
---

# @roost/adapter-local

## 职责与契约

`@roost/adapter-local` 是进程内平台适配器（`platform: "local"`，`kind: adapter`），供终端 `chat`、WebUI（030）与沙箱复用，不访问网络、不创建定时器。

模块 `localAdapterModule`（`name: "adapter-local"`）加载后提供两个内核服务：

- `adapter.local@1`：`LocalAdapter` 实例（同时满足 `AdapterBot`）。
- `adapter.local.capabilities@1`：`AdapterCapabilities`，默认 `{ markdown: false, buttons: false, recall: false, edit: false, mediaUpload: false, maxTextLen: 4000 }`。终端文本默认不开启 Markdown（agent-command 会降级为纯文本）；`maxTextLen` 控制长回复分片长度（与 QQ 2000 区分），可通过配置覆盖并校验为正整数。

`manifest.json` 声明 `provides: ["adapter@1", "platform:local"]`、`permissions: []`、`platforms: ["node", "dsh", "android"]`。

## 配置与 API

| 配置字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `botId` | `string` | `"local-bot"` | 适配器 `id`（即 `adapter.id`），也是入站消息默认 `botId`；agent-command 发送前核验 `adapter.id === message.botId` |
| `capabilities` | `Partial<AdapterCapabilities>` | `LOCAL_CAPABILITIES` | 覆盖默认能力字段 |
| `logger` | `(line: string) => void` | 无 | 诊断日志（无订阅者投递、订阅者回调抛错时记录，不输出消息正文） |
| `now` / `uuid` | 函数 | `Date.now` / `crypto.randomUUID` | 时间与消息 id 注入点 |
| `emit` | `(message) => void` | 模块内绑定 `ctx.emit("message.received", message)` | 入站投递回调；`emitInbound` 同步返回构造的 `Message` |

### `emitInbound(input?) → Message`

- 字段：`id?`、`text?` 或 `segments?`（二者只能给一个，均缺省拒绝）、`channel?: { id?, type?: "private" | "group" }`、`sender?: { id, role?: "owner"|"admin"|"member" }`、`botId?`。
- 缺省：通道 `{ id: "local", type: "private" }`，sender `{ id: "local-user" }`，botId 为配置 `botId`。
- 校验：空字符串/纯空白必填字段、非法 `channel.type`、非法 `sender.role`、非数组或空 `segments` 均抛出以 `adapter-local:` 开头的错误，不发出事件。关闭后调用抛出 `adapter-local: adapter is closed`。

### `onSend(listener)`、`send(message)` 与关闭

- `onSend(listener)` 返回取消订阅函数；`send(message)` 将消息投递给当前全部订阅者并返回 `{ id: message.id }`。订阅者异常被隔离并记一条不含正文的日志。
- 无订阅者时的口径：**不报错、不丢弃结果语义**，仍返回 `{ id }` 并在配置 `logger` 时记录一条无订阅者提示（适合尚未挂载界面的测试/沙箱）。
- `ready` 在模块加载即 resolve；`close()` 幂等，清空订阅者并标记关闭；关闭后 `onSend` 返回空取消函数、`send` 拒绝、`emitInbound` 抛错，不再投递。

## 示例

```ts
import { createContext } from "@roost/kernel";
import { localAdapterModule, type LocalAdapter } from "@roost/adapter-local";

const ctx = createContext();
ctx.plugin(localAdapterModule, { botId: "local-bot" });
const adapter = ctx.get<LocalAdapter>("adapter.local@1")!;
const off = adapter.onSend((message) => console.log(message.segments));
adapter.emitInbound({ text: "hello" });
await adapter.close();
off();
await ctx.dispose();
```
