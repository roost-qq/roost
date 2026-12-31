---
id: PKG-STORAGE-SQLITE-EN
title: "@roost/storage-sqlite SQLite key/value storage module"
lang: en
type: readme
status: active
updated: 2026-12-31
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

The database records versions per module in `roost_schema_migrations(module TEXT PRIMARY KEY, version INTEGER NOT NULL)` (currently `storage-sqlite` = `1`). Migrations are an ordered array; on open, the module reads the record and `PRAGMA user_version` inside one `BEGIN IMMEDIATE` transaction, rechecks inside the transaction, applies pending migrations and updates the record, rolling back with the original error on failure. When sharing one SQLite file with `@roost/session-builtin`, each module tracks its own version without overwriting the other, and both table sets are created in either initialization order.

- Existing module record: a record newer than the target is refused and the database is preserved; an equal record skips migrations; an older record runs pending migrations and updates the record.
- Legacy database (no migration table, existing `kv` table and `PRAGMA user_version = 1`): treated as current, no DDL is re-run, the module record is backfilled and existing data is preserved.
- Missing module tables (even when another module already set the global `user_version = 1`): this module runs its migrations from 0 and writes its record.
- Legacy global `PRAGMA user_version` newer than supported with no module record/tables: refused before creating the migration table, leaving the original database and tables unchanged.
- Open failures (for example a corrupt file) produce a clear error without overwriting or replacing the original file. The global `PRAGMA user_version` is still advanced to `1` for compatibility with older tools.
- The key/value data format itself is not converted; later compatibility modules own historical format migration.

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
