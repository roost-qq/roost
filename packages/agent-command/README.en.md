---
id: PKG-AGENT-COMMAND-EN
title: "@roost/agent-command command and conversation agent module"
lang: en
type: readme
status: active
updated: 2026-12-30
tags: [agent, command, trigger, session, output]
summary: AstrBot-style command and conversation agent module (kind agent, L1) covering trigger routing, per-scope context, ai.chat calls, Markdown downgrade and splitting, permission and group-switch commands, redacted logging and metrics.
related: [PKG-AGENT-COMMAND, PKG-SESSION-BUILTIN, PKG-ADAPTER-QQ-OFFICIAL]
---

# @roost/agent-command

## Purpose

`@roost/agent-command` is the 0.1 basic conversation orchestration module (`kind: agent`, L1, zero third-party dependencies, no `node:*` imports in `src`). It listens to the kernel `message.received` event and runs access control, command parsing, group switch and trigger routing, session context assembly, `ai.chat@1` calls, output downgrade and splitting, and paced sending. It provides the `agent@1` and `agent-command.metrics@1` services.

The module declares `inject: ["session@1", "ai.chat@1"]`. The adapter `adapter.<platform>@1`, capability service `adapter.<platform>.capabilities@1` and optional `storage.kv@1` are resolved at runtime. `manifest.json` declares `platforms: ["node", "dsh", "android", "ios"]`, `permissions: ["storage", "net"]`, `isolation: "in-process"` and `provides: ["agent@1"]`.

## Configuration and defaults

| Field | Type | Default | Description |
|---|---|---|---|
| `aiService` | `string` | `"ai.chat@1"` | AI chat service name |
| `sessionService` | `string` | `"session@1"` | Session history service name |
| `adapterService` | `string` | unset | Adapter service name override, may contain `{platform}`; defaults to `adapter.<platform>@1` |
| `capabilitiesService` | `string` | unset | Capability service override, may contain `{platform}`; defaults to `adapter.<platform>.capabilities@1` |
| `systemPrompt` | `string` | `"你是 Roost 机器人，回答简洁、准确、有帮助。"` | System prompt; empty string omits the system message |
| `maxMessages` | `number` | `40` | History message budget passed to `session.history` |
| `maxChars` | `number` | `8000` | History character budget (`content.length`) |
| `model` | `string` | unset | Forwarded as `ChatRequest.model`; provider default when unset |
| `stream` | `boolean` | `false` | Calls `chatStream` and collects deltas internally; never streams directly to the platform |
| `emptyReply` | `string` | `""` | Fixed reply when triggered content is empty; empty string means no reply and no model call |
| `errorReply` | `string` | `"抱歉，模型调用失败，请稍后再试。"` | Readable error notice on model/session failures |
| `allowSelfReset` | `boolean` | `true` | Whether private-chat users may run `/reset`; groups always require owner/admin |
| `groupDefaultEnabled` | `boolean` | `true` | Default group switch state when no persisted record exists |
| `namespace` | `string` | `"agent-command"` | `storage.kv@1` namespace |
| `trigger.prefixes` | `string[]` | `["!"]` | Explicit trigger prefixes, non-empty strings |
| `trigger.mention` | `boolean` | `true` | Enables @bot triggering |
| `trigger.keywords` | `string[]` | `[]` | Keyword triggers (case-insensitive, first occurrence stripped) |
| `trigger.privateDirect` | `boolean` | `true` | Direct private-chat trigger |
| `trigger.groupPassthrough` | `"off"\|"mention"\|"always"` | `"mention"` | Group policy: `off` never triggers in groups (private only); `mention` triggers only on @/prefix/keyword; `always` passes all group messages (noise and cost risk) |
| `trigger.mentionPlatforms` | `string[]` | `["qq-official"]` | Platforms whose group messages are inherently @bot |
| `access.owners` | `string[]` | `[]` | Owners as `platform:id` or plain `id` |
| `access.admins` | `string[]` | `[]` | Admins in the same format |
| `access.whitelist.users/groups` | `string[]` | `[]` | Whitelist (active only when non-empty); `users` checks sender, `groups` checks group container |
| `access.blacklist.users/groups` | `string[]` | `[]` | Blacklist; matches are ignored silently and take precedence over whitelist and triggers |
| `output.format` | `"plain"\|"markdown"` | `"plain"` | Markdown is kept only when configured as `markdown` and capabilities declare `markdown: true` |
| `output.maxTextLen` | `number` | unset | Chunk length; defaults to capability `maxTextLen` or 2000; never exceeds the capability limit |
| `output.quote` | `boolean` | `false` | When true, the first chunk starts with `{type:"reply", messageId}` (mapped to `msg_id` by the adapter) |
| `output.minIntervalMs` | `number` | `0` | Minimum interval between sends in the same scope |
| `output.maxReplyChars` | `number` | `10000` | Reply safety limit; excess is truncated with a marker |
| `logger` | `(line: string) => void` | unset (silent) | Structured single-line log callback; never logs full bodies or credentials |
| `secrets` | `string[]` | `[]` | Extra redaction terms replaced by `***` in logs and `/status` |
| `scopePolicy` | `ScopePolicy` | `{}` | Scope policy; 0.1 defaults to `per-chat` + `per-channel-peer` |
| `now` / `sleep` / `uuid` | injection points | `Date.now` / `setTimeout` / `crypto.randomUUID` with counter fallback | Virtual clock and sleep injection for tests |

Invalid configuration throws an error prefixed with `agent-command: <field>`.

## Trigger priority and QQ group @ semantics

The pure function `decideTrigger(message, trigger, botIdentity?)` returns `{ triggered, reason, content }`. Priority from highest to lowest:

1. **Self-message ignore**: `sender.id` equal to `message.botId`, `"bot"` or `botIdentity.id` yields `reason: "self"` to prevent reply loops.
2. **Command**: recognized `/reset`, `/new`, `/status`, `/on`, `/off`, `/help` yield `reason: "command"` and are executed without model calls or history writes; unknown `/xxx` continues as a normal message.
3. **Group-off gate**: group-like containers with `groupPassthrough: "off"` yield `reason: "group-off"` (commands still work because they are evaluated first).
4. **Explicit prefix**: first configured prefix is matched and stripped exactly once while keeping the body; a bare prefix returns `triggered: true` with `content: ""`, handled by the `emptyReply` rule.
5. **@mention**: a `{type:"mention", userId}` segment matching the bot account; or the platform is in `mentionPlatforms` (default `qq-official`) and `channel.type === "group"`. The latter reflects that QQ official only delivers `GROUP_AT_MESSAGE_CREATE`, whose inbound message has only text segments and no mention segment. Other platforms' ordinary group messages are not affected and still require a real mention segment, prefix or keyword.
6. **Keyword**: case-insensitive match, stripping the first occurrence of the original keyword once.
7. **Private direct**: private messages trigger directly when `privateDirect` is true.
8. **Group passthrough**: triggers when `groupPassthrough: "always"`, otherwise not triggered (`reason: "none"`).

## Pipeline and error handling

```
message.received
  -> access control (blacklist first; non-empty whitelist enforced; silent ignore on reject)
  -> decideTrigger: command branch executes commands (no history, no model call)
  -> group switch check (group-like containers only; disabled groups ignore non-command messages)
  -> per-scope in-process serial queue (serial within a scope, parallel across scopes)
  -> adapter presence check (missing => ignored:no-adapter, no history write)
  -> session.append(user) -> session.history(maxMessages, maxChars)
  -> buildChatMessages(systemPrompt + non-system history + current user exactly once)
  -> ai.chat (or chatStream internally collected when stream=true)
  -> session.append(assistant) -> format downgrade -> truncate -> split -> paced send
```

- Model failure: increments `modelErrors`, logs a redacted summary, does not append assistant history, sends `errorReply`.
- Empty model output: counts `ignored:empty-model`, does not append assistant history, sends nothing.
- User append or history read failure: increments `sessionErrors`, sends `errorReply`, does not call the model.
- Assistant append failure: increments `sessionErrors` and logs; the generated reply is still delivered.
- Mid-send failure: increments `sendErrors`, stops remaining chunks, counts unsent chunks as `dropped`, never throws unhandled, and the queue keeps processing later messages.
- Missing adapter: counts `ignored:no-adapter`; missing capabilities degrade to `markdown: false` and `maxTextLen: 2000`.
- `dispose`: removes the `message.received` listener and the `agent@1`/metrics services, clears queues and pacing state, and is idempotent; in-flight work checks the disposed flag after the model returns and before sending.

## Markdown downgrade and splitting rules

`toPlainText(markdown)` is pure:

- Fenced code blocks (3+ backticks or tildes) drop fence lines and the info string while preserving inner lines verbatim without inline processing; unclosed fences extend to the end. Lines indented by four spaces or a tab are preserved literally.
- Inline code drops backticks (one leading/trailing space stripped per CommonMark when content is not all spaces); backslash escapes become literal characters.
- Emphasis `***`, `**`, `*`, `__`, `_`, `~~` lose markers; `_` only matches at word boundaries so `snake_case` survives.
- Headings drop leading `#` and optional closing `#`; `#hashtag` is not a heading; `===`/`---` setext headings are supported.
- Unordered lists normalize to `- `, ordered lists keep number and `. `; blockquote `>` prefixes are stripped layer by layer.
- Links `[text](url)` become `text (url)`; images `![alt](url)` become `alt (url)` (`(url)` when alt is empty); autolinks `<https://…>` keep the URL.
- GFM tables drop the delimiter row, strip outer pipes, split on unescaped `|` and join cells with ` | `.
- HTML comments and tags are removed; plain text input is returned unchanged (idempotency baseline).

`splitReply(text, maxLen)` is pure: `text.length <= maxLen` returns one chunk and empty text returns `[]`. Boundary priority is paragraph blank line → newline → sentence punctuation (`。！？.!?;；`, including trailing closing quotes/brackets) → space/tab → hard cut. Cuts never split surrogate pairs or CRLF; cuts inside fenced code block ranges are skipped when a valid boundary exists, while a fence longer than the limit is hard-cut at the limit. Chunk concatenation strictly equals the original text. `truncateReply` counts its truncation marker within `maxReplyChars`, so the result never exceeds the limit.

## Command and permission matrix

| Command | Owner/admin | Member (private) | Member (group) | Effect |
|---|---|---|---|---|
| `/help` | allowed | allowed | allowed | Replies with help and trigger modes |
| `/reset`, `/new` | allowed | allowed when `allowSelfReset` | denied with readable reply | `session.reset(current scopeId)` |
| `/status` | allowed | denied with readable reply | denied with readable reply | Prints scopeId, trigger mode, model name, window, group switch and metrics (redacted) |
| `/on`, `/off` | allowed | replies that private chats need no switch | denied with readable reply | Persists the current group switch |
| Unknown `/xxx` | falls through to normal trigger rules | same | same | — |

Permissions rely only on the current message's `sender.id` and configured lists; `sender.role`, quoted messages and history never grant authority. Entries fall into two forms: entries containing `:` are platform-qualified `platform:id`, split at the first colon (later colons belong to the id), and match only when both platform and id equal the target exactly; entries with an empty platform or empty id never match, and qualified entries are never compared against the raw `sender.id`. Entries without `:` are platform-agnostic plain ids and match the same raw id on any platform (`platform:id` is recommended for cross-platform disambiguation). Matching is exact: no trimming and no case folding; the same rules apply to owners, admins, user/group whitelist and blacklist. Blacklist always rejects (including owners/admins). When a group is disabled all normal messages are ignored; only owners/admins can restore it with `/on`.

The group switch key is `group-switch:<platform>:<botAccount>:<channelId>` stored in `storage.kv@1` as `"1"`/`"0"`. `/on` and `/off` write to `storage.kv@1` first and only update in-memory state and report success after persistence succeeds; a write failure throws and the command replies `开启群对话失败，未生效，请稍后再试。` or `关闭群对话失败，未生效，请稍后再试。` without changing in-memory state. On reads, `"1"`/`"0"` updates the last-known value and any other value uses `groupDefaultEnabled`; if KV exists but reading fails, the last-known value is used when available, otherwise the switch fails closed as disabled and logs one `storage-fallback` event — it never falls back to `groupDefaultEnabled` to re-open a group. When `storage.kv@1` is missing the store degrades to an instance-local `Map` with one `storage-fallback` log; that fallback is not shared across instances, and production deployments should configure `storage.kv@1`.

## Logging, redaction and metrics

Logs are single-line `[agent-command] event=... key="value"` entries with `messageId`, `scopeId`, `reason`, `contentLength`, `durationMs`, `chunks` and similar fields; user/model bodies are never logged. Strings pass through `redactSecrets`, which masks configured `secrets`, `Bearer …`, `sk-…` and `api_key/token/secret/password/authorization` assignments; errors record only type and message summary capped at 300 characters.

The `agent-command.metrics@1` service exposes `snapshot()` (defensive copy): `received`, `triggered`, `ignored` with `ignoredByReason` (`self`, `blacklist-user`, `blacklist-group`, `whitelist-user`, `whitelist-group`, `group-disabled`, `group-off`, `not-triggered`, `empty`, `empty-model`, `no-adapter`, `invalid`, `disposed`), `modelCalls`, `modelErrors`, `replies`, `chunks` (planned chunks), `sent` (successful sends), `dropped` (unsent chunks), `rateLimited` (waits caused by `minIntervalMs`), `commandHandled`, `sendErrors`, `sessionErrors`.

## Failure conditions and limitations

- 0.1 does not include tool calls/MCP, persona/memory/mood, direct platform streaming or legacy migration; `ScopePolicy` supports only `per-chat`, the two `dmScope` modes and `group: "group-shared"`; other explicit values (`per-member`, `hybrid`, `memoryScope`, `threadInherit`) are rejected by `resolveScopeId`.
- Without `storage.kv@1`, group switches are process-local only; write failures report an explicit error and read failures use the last-known value or fail closed as disabled.
- With `maxMessages: 0`, the current user input is still appended to the model messages so the active question is never trimmed away.
- Without an adapter all replies are ignored and counted as `no-adapter`.

## Example

```ts
import { createContext } from "@roost/kernel";
import { hostNodeModule } from "@roost/host-node";
import { sessionBuiltinModule } from "@roost/session-builtin";
import { storageSqliteModule } from "@roost/storage-sqlite";
import { agentCommandModule } from "@roost/agent-command";

const ctx = createContext();
ctx.plugin(hostNodeModule, { dataDir: "./data" });
ctx.plugin(sessionBuiltinModule, { file: "sessions.db" });
ctx.plugin(storageSqliteModule, { file: "storage.db" });
// adapter.qq-official@1 and ai.chat@1 are provided by their modules
ctx.plugin(agentCommandModule, {
  model: "example-model",
  systemPrompt: "你是 Roost 机器人，回答简洁、准确、有帮助。",
  trigger: { prefixes: ["!"], keywords: ["机器人"], groupPassthrough: "mention" },
  access: { owners: ["qq-official:owner-openid"], admins: [] },
  output: { format: "plain", quote: true, minIntervalMs: 300 },
  secrets: ["replace-with-real-secret"],
});
```
