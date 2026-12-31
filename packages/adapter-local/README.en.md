---
id: PKG-ADAPTER-LOCAL-EN
title: "@roost/adapter-local Local In-Process Platform Adapter"
lang: en
type: readme
status: active
updated: 2026-12-31
tags: [adapter, local, platform]
summary: In-process local platform adapter (platform local, kind adapter) with inbound emission, outbound onSend subscription, capabilities and bounded lifecycle, with no network or timers.
related: [PKG-ADAPTER-LOCAL, PKG-RUNTIME-EN, PKG-UI-CLI-EN]
---

# @roost/adapter-local

## Purpose and contract

`@roost/adapter-local` is an in-process platform adapter (`platform: "local"`, `kind: adapter`) shared by terminal `chat`, WebUI (030) and the sandbox. It never touches the network or creates timers.

`localAdapterModule` (`name: "adapter-local"`) provides two kernel services:

- `adapter.local@1`: the `LocalAdapter` instance (also an `AdapterBot`).
- `adapter.local.capabilities@1`: `AdapterCapabilities`, default `{ markdown: false, buttons: false, recall: false, edit: false, mediaUpload: false, maxTextLen: 4000 }`. Terminal text disables Markdown by default (agent-command downgrades to plain text); `maxTextLen` sets reply chunking (distinct from QQ's 2000) and can be overridden with a positive integer.

`manifest.json` declares `provides: ["adapter@1", "platform:local"]`, `permissions: []` and `platforms: ["node", "dsh", "android"]`.

## Configuration and API

| Field | Type | Default | Description |
|---|---|---|---|
| `botId` | `string` | `"local-bot"` | Adapter `id` and default inbound `botId`; agent-command verifies `adapter.id === message.botId` before sending |
| `capabilities` | `Partial<AdapterCapabilities>` | `LOCAL_CAPABILITIES` | Capability overrides |
| `logger` | `(line: string) => void` | none | Diagnostic log for zero-subscriber sends and listener failures (never logs message text) |
| `now` / `uuid` | functions | `Date.now` / `crypto.randomUUID` | Clock and message id injection |
| `emit` | `(message) => void` | bound to `ctx.emit("message.received", message)` in the module | Inbound delivery callback; `emitInbound` synchronously returns the built `Message` |

### `emitInbound(input?) → Message`

- Fields: `id?`, `text?` or `segments?` (exactly one; both or neither rejected), `channel?: { id?, type?: "private" | "group" }`, `sender?: { id, role?: "owner"|"admin"|"member" }`, `botId?`.
- Defaults: channel `{ id: "local", type: "private" }`, sender `{ id: "local-user" }`, botId from config.
- Validation: empty/blank required strings, unknown `channel.type`, unknown `sender.role` or non-array/empty `segments` throw an error prefixed with `adapter-local:` and emit nothing. Calls after close throw `adapter-local: adapter is closed`.

### `onSend(listener)`, `send(message)` and close

- `onSend(listener)` returns an unsubscribe function; `send(message)` delivers to all current subscribers and returns `{ id: message.id }`. Listener exceptions are isolated and logged without message content.
- Zero subscribers: `send` **does not throw**, still returns `{ id }`, and records one zero-subscriber note through `logger` when configured (suitable for headless tests/sandboxes).
- `ready` resolves immediately on load; `close()` is idempotent, clears subscribers and marks closed. After close, `onSend` returns a no-op unsubscribe, `send` rejects and `emitInbound` throws; nothing is delivered.

## Example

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
