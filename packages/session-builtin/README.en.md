---
id: PKG-SESSION-BUILTIN-EN
title: "@roost/session-builtin built-in session store module"
lang: en
type: readme
status: active
updated: 2026-12-31
tags: [session, sqlite, scope]
summary: Built-in session@1 service over Host SQLite providing per-scope history append, window trimming, reset statistics and the 0.1 default scopeId resolution.
related: [PKG-SESSION-BUILTIN]
---

# @roost/session-builtin

## Purpose

`@roost/session-builtin` is the built-in implementation of `session@1` (`kind: feature`, `platforms: ["node", "dsh", "android"]`). It persists standalone session history in SQLite: messages are isolated by `scopeId`, with append, history, window trimming, reset and statistics, and concurrent writes to one scope are serialized in-process.

The module kind is `feature`: it provides a session capability service (a sibling implementation to `session-dsh` for `session@1`) rather than a generic storage backend, and declares `permissions: ["storage"]`. Its source depends only on `@roost/kernel` and `@roost/sdk` and imports neither `node:*` nor third-party packages.

## Configuration

| Field | Type | Default | Description |
|---|---|---|---|
| `file` | `string` | `"sessions.db"` | Database path confined to the host `dataDir` |
| `window.maxMessages` | `number` | unset | Default message-count budget for history reads |
| `window.maxChars` | `number` | unset | Default character budget for history reads (`content.length`) |
| `busyTimeoutMs` | `number` | Host default (5000) | `PRAGMA busy_timeout` applied after opening; non-negative integer |

The module declares `inject: ["host@1"]`. When both `window` and a per-call `history` option are set, the smaller value wins.

## Schema version and compatibility

The database records versions per module in `roost_schema_migrations(module TEXT PRIMARY KEY, version INTEGER NOT NULL)` (currently `session-builtin` = `1`); migrations are an ordered array whose checks and writes run inside one `BEGIN IMMEDIATE` transaction. When sharing one SQLite file with `@roost/storage-sqlite`, each module tracks its own version without overwriting the other, and both table sets are created in either initialization order. Tables:

- `sessions(scope_id PRIMARY KEY, created_at, updated_at, reset_count)`;
- `session_messages(id PRIMARY KEY, scope_id REFERENCES sessions ON DELETE CASCADE, seq, role, content, segments, origin, meta, at, UNIQUE(scope_id, seq))`;
- index `session_messages(scope_id, seq)`.

Compatibility and upgrade rules:

- Legacy databases created by older versions (old `sessions`/`session_messages` tables with `PRAGMA user_version = 1` and no module record) are treated as current: no DDL is re-run and the module record is backfilled; existing data is preserved.
- Fresh databases, or databases where another module already set `user_version = 1` without this module's tables, run this module's migrations from 0 and write its record regardless of the global `user_version`.
- A module record or legacy global `user_version` newer than the code is refused and the original database is preserved; a corrupt file produces a clear error without overwriting the original. The global `PRAGMA user_version` is still advanced to `1` for compatibility with older tools.

`segments`, `origin` and `meta` are stored as JSON text. On read, malformed JSON drops only that optional field instead of failing the whole history.

## Writes and concurrency

`append` runs inside a `BEGIN IMMEDIATE` transaction, allocates `seq = MAX(seq) + 1`, inserts messages and updates `sessions.updated_at`. Array input receives consecutive `seq` values in order, and any single failure rolls back the whole batch. An in-process Promise queue per `scopeId` serializes `append` and `reset` in call order for the same scope while different scopes proceed independently; `history` and `stats` wait for that scope's queue to drain before reading, and `scopes` waits for all queues, so reads immediately following writes observe the latest state. `reset` deletes only the target scope's messages and increments `reset_count`; repeated resets keep incrementing, and resetting an unknown scope creates its `sessions` row.

## Window rules (`trimWindow`)

The pure function `trimWindow(entries, { maxMessages?, maxChars?, includeSystem? })` follows these rules:

1. With `includeSystem` true (default), `system` entries stay at the head and never consume `maxMessages`/`maxChars`; with `includeSystem: false` they are omitted.
2. Non-system entries are kept from newest backwards until the message or character budget is reached (each counts `content.length`).
3. When both `maxMessages` and `maxChars` are positive, the newest non-system entry is always kept even if it alone exceeds `maxChars`; a zero budget keeps no non-system entries.
4. Output preserves ascending `seq` order. `history` first applies `limit` (most recent N entries) and then the window budget merged with configuration.

## scopeId rules and limitations (0.1)

`resolveScopeId(chat, policy?)` returns an opaque identifier prefixed with `scp2_`, containing `base64url(encodeKey(["scp2", platform, botAccount, kind, ...tail]))`: structured JSON-array encoding guarantees that fields containing `:`, U+001F, NUL, quotes, Unicode or lone surrogates can never collide. The output is deterministic, URL/key safe and stable across processes, and neither parses nor emits legacy `chatId`/`sessionKey` templates. `decodeScopeId(id)` restores the structured fields of a `scp2_` id; legacy `scp_` ids and malformed inputs return `undefined`.

- Groups, channels and threads default to `per-chat`: isolated by `platform + botAccount + container.kind + container.id` (threads also include `parentId`).
- Private chats default to `per-channel-peer`: isolated by `platform + botAccount + peerId`, where `peerId` falls back to `senderId` and then `container.id`.
- Private chat `per-channel`: isolated by `platform + botAccount + container.id`, ignoring `peerId`.
- 0.1 supports only the two `dmScope` values above, the `per-chat` container mode and `group: "group-shared"` (the default, accepted explicitly). `per-thread`, `per-guild`, `linked-channels`, `per-member`, `hybrid`, `per-peer`, `main` and similar modes, as well as any explicit `memoryScope` or `threadInherit` value (including `"none"`), arrive in 0.2+; passing them now raises a clear `scope:`-prefixed error before any identifier is generated.
- New/old key compatibility and migration: new versions emit only `scp2_`. Historical `scp_` rows written by older versions stay in the database and are not rewritten automatically, and `resolveScopeId` will never emit them again. Callers or migration tools that need to continue old session history must map or move that data explicitly from the legacy `scp_` ids; 0.1 ships no automatic migration.

## Failure conditions

- Missing `host@1`: the kernel keeps the module pending; direct `apply` throws `session-builtin: missing host@1 service`.
- Newer or corrupt database: readable errors prefixed with `session-builtin: `, with the original file preserved.
- Invalid input: non-empty `scopeId`, role in `system|user|assistant|tool`, string `content`.
- Calls after close: throw `session-builtin: service is closed`.

## Example

```ts
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { hostNodeModule } from "@roost/host-node";
import { resolveScopeId, sessionBuiltinModule } from "@roost/session-builtin";

const ctx = createContext();
ctx.plugin(hostNodeModule, { dataDir: "./data" });
ctx.plugin(sessionBuiltinModule, { file: "sessions.db", window: { maxMessages: 20 } });

const scopeId = resolveScopeId({
  platform: "qq",
  botAccount: "bot-1",
  container: { kind: "group", id: "group-1" },
});
const sessions = ctx.get(CONTRACTS.session);
await sessions.append(scopeId, [
  { role: "system", content: "You are helpful." },
  { role: "user", content: "Hello" },
]);
const history = await sessions.history(scopeId, { maxMessages: 10 });
await ctx.dispose();
```
