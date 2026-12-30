---
id: PKG-STORAGE-SQLITE-EN
title: "@roost/storage-sqlite SQLite key/value storage module"
lang: en
type: readme
status: active
updated: 2026-12-30
tags: [storage, sqlite, storage-kv]
summary: Namespace key/value storage module implementing storage.kv@1 over Host SQLite, with schema version checks, atomic writes and corruption/newer-version protection.
related: [PKG-STORAGE-SQLITE]
---

# @roost/storage-sqlite

## Purpose

`@roost/storage-sqlite` is the minimal SQLite implementation of `storage.kv@1` (`kind: storage`, `platforms: ["node", "dsh", "android"]`). The module opens its database through `host.sql` from `host@1` and provides namespace-isolated string key/value access. Callers serialize structured values themselves.

The package depends only on the `@roost/kernel` and `@roost/sdk` workspace packages; its source imports neither `node:*` nor any third-party package.

## Configuration

| Field | Type | Default | Description |
|---|---|---|---|
| `file` | `string` | `"storage.db"` | Database path confined to the host `dataDir`; relative paths resolve against `dataDir` |
| `busyTimeoutMs` | `number` | Host default (5000) | `PRAGMA busy_timeout` applied after opening; must be a non-negative integer |

The module declares `inject: ["host@1"]`; without `host@1` the kernel keeps the module `PENDING` and activates it once the host provides the service.

## Service contract (`storage.kv@1`)

- `get(namespace, key)`: returns the string value or `undefined` when absent.
- `set(namespace, key, value)`: upserts with a single `INSERT ... ON CONFLICT DO UPDATE` statement and commits.
- `delete(namespace, key)`: deletes and reports whether a row was removed.
- `list(namespace, prefix?)`: returns `{ key, value }` entries in lexicographic key order, optionally filtered by prefix.
- `clear(namespace?)`: clears only the given namespace, or all namespaces when omitted.
- `close()`: closes the database idempotently; later calls fail with a readable error.

All methods execute synchronously on one connection, so promise completion order matches call order. Errors always carry the `storage-sqlite: ` prefix.

## Schema version and compatibility

The database stores its schema version in `PRAGMA user_version`, currently `1`. Migrations are defined as an ordered array and applied in order inside a `BEGIN IMMEDIATE` transaction when opening an older database; the transaction re-reads `user_version`, skips duplicate work if another connection already migrated, and rolls back with an error if the version is newer than the target.

- A database newer than the code is refused and preserved as-is; it is never rebuilt or cleared.
- Open failures (for example a corrupt file) produce a clear error without overwriting or replacing the original file.
- Legacy data migration is out of scope; later compatibility modules own historical formats.

## Failure conditions

- Missing `host@1`: the kernel leaves the module pending; direct `apply` throws `storage-sqlite: missing host@1 service`.
- Newer database version: throws `storage-sqlite: database schema version ... is newer than supported version ...`.
- Corrupt or unreadable database: throws `storage-sqlite: database "..." is corrupt or unreadable ...` and keeps the file untouched.
- Invalid arguments: namespace and key must be non-empty strings, value must be a string and `busyTimeoutMs` must be a non-negative integer.
- Calls after close: throw `storage-sqlite: service is closed`.

## Example

```ts
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { hostNodeModule } from "@roost/host-node";
import { storageSqliteModule } from "@roost/storage-sqlite";

const ctx = createContext();
ctx.plugin(hostNodeModule, { dataDir: "./data" });
ctx.plugin(storageSqliteModule, { file: "storage.db", busyTimeoutMs: 3000 });

const kv = ctx.get(CONTRACTS.storageKv);
await kv.set("settings", "theme", "dark");
const theme = await kv.get("settings", "theme");
await kv.close();
await ctx.dispose();
```
