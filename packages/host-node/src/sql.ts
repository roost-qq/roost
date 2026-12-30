// SPDX-License-Identifier: MPL-2.0
/**
 * SQLite Host API implementation backed by Node's built-in `node:sqlite`.
 * Databases are confined to dataDir, opened with WAL/busy_timeout, and
 * wrapped so errors carry a stable prefix without echoing bound parameters.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HostDatabase, HostSql } from "@roost/sdk";
import { resolveDataPath } from "./paths.js";

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const SQL_SUMMARY_LIMIT = 120;
const ERROR_DETAIL_LIMIT = 160;
const CORRUPTION_PATTERN = /not a database|corrupt|malformed/i;

type SqlParam = null | number | bigint | string | Uint8Array;

export interface NodeSqlOptions {
  dataDir: string;
  busyTimeoutMs?: number;
}

export interface NodeSqlRuntime {
  readonly sql: HostSql;
  closeAll(): void;
}

interface TextSlice {
  text: string;
  limit: number;
}

interface SqlErrorInput {
  operation: string;
  sql: string;
  error: unknown;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncateText(input: TextSlice): string {
  if (input.text.length <= input.limit) return input.text;
  return `${input.text.slice(0, input.limit)}...`;
}

function summarizeSql(input: { sql: string }): string {
  const flat = input.sql.replace(/\s+/g, " ").trim();
  if (flat.length === 0) return "(empty)";
  return truncateText({ text: flat, limit: SQL_SUMMARY_LIMIT });
}

function toSqlError(input: SqlErrorInput): Error {
  const summary = summarizeSql({ sql: input.sql });
  const detail = truncateText({ text: messageOf(input.error), limit: ERROR_DETAIL_LIMIT });
  return new Error(`host-node sql: ${input.operation} failed for "${summary}": ${detail}`);
}

function normalizeBusyTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_BUSY_TIMEOUT_MS;
  if (typeof value !== "number") throw new Error("host-node sql: busyTimeoutMs must be a non-negative integer");
  if (!Number.isInteger(value)) throw new Error("host-node sql: busyTimeoutMs must be a non-negative integer");
  if (value < 0) throw new Error("host-node sql: busyTimeoutMs must be a non-negative integer");
  return value;
}

function wrapDatabase(raw: DatabaseSync, openSet: Set<HostDatabase>): HostDatabase {
  let closed = false;
  const ensureOpen = (operation: string): void => {
    if (closed) throw new Error(`host-node sql: database is closed (${operation})`);
  };
  const bind = (params: unknown[] | undefined): SqlParam[] => (params ?? []) as SqlParam[];
  const db: HostDatabase = {
    get closed() {
      return closed;
    },
    exec(sqlText) {
      ensureOpen("exec");
      try {
        raw.exec(sqlText);
      } catch (error) {
        throw toSqlError({ operation: "exec", sql: sqlText, error });
      }
    },
    run(sqlText, params) {
      ensureOpen("run");
      try {
        const result = raw.prepare(sqlText).run(...bind(params));
        return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
      } catch (error) {
        throw toSqlError({ operation: "run", sql: sqlText, error });
      }
    },
    get<T = Record<string, unknown>>(sqlText: string, params?: unknown[]): T | undefined {
      ensureOpen("get");
      try {
        const row = raw.prepare(sqlText).get(...bind(params));
        return (row === undefined ? undefined : { ...row }) as T | undefined;
      } catch (error) {
        throw toSqlError({ operation: "get", sql: sqlText, error });
      }
    },
    all<T = Record<string, unknown>>(sqlText: string, params?: unknown[]): T[] {
      ensureOpen("all");
      try {
        return raw
          .prepare(sqlText)
          .all(...bind(params))
          .map((row) => ({ ...row })) as unknown as T[];
      } catch (error) {
        throw toSqlError({ operation: "all", sql: sqlText, error });
      }
    },
    close() {
      if (closed) return;
      closed = true;
      openSet.delete(db);
      try {
        raw.close();
      } catch (error) {
        throw new Error(`host-node sql: close failed: ${messageOf(error)}`);
      }
    },
  };
  return db;
}

function initializeRaw(raw: DatabaseSync, config: { busyTimeoutMs: number; file: string }): void {
  try {
    raw.exec(`PRAGMA busy_timeout = ${config.busyTimeoutMs}`);
    try {
      raw.exec("PRAGMA journal_mode = WAL");
    } catch (error) {
      if (CORRUPTION_PATTERN.test(messageOf(error))) throw error;
      /* In-memory or unsupported journal modes keep SQLite's default; noted in docs. */
    }
    raw.exec("PRAGMA foreign_keys = ON");
  } catch (error) {
    try {
      raw.close();
    } catch {
      /* best-effort cleanup while reporting the original failure */
    }
    throw new Error(`host-node sql: initialize failed for "${summarizeSql({ sql: config.file })}": ${messageOf(error)}`);
  }
}

export function createNodeSql(options: NodeSqlOptions): NodeSqlRuntime {
  const busyTimeoutMs = normalizeBusyTimeout(options.busyTimeoutMs);
  const openSet = new Set<HostDatabase>();
  const sql: HostSql = {
    open(file) {
      if (typeof file !== "string" || file.trim().length === 0) {
        throw new Error("host-node sql: database file must be a non-empty string");
      }
      const target = resolveDataPath(options.dataDir, file);
      mkdirSync(dirname(target), { recursive: true });
      let raw: DatabaseSync;
      try {
        raw = new DatabaseSync(target);
      } catch (error) {
        throw new Error(`host-node sql: open failed for "${summarizeSql({ sql: file })}": ${messageOf(error)}`);
      }
      initializeRaw(raw, { busyTimeoutMs, file });
      const db = wrapDatabase(raw, openSet);
      openSet.add(db);
      return db;
    },
  };
  return {
    sql,
    closeAll() {
      for (const db of [...openSet]) {
        try {
          db.close();
        } catch {
          /* disposal continues even if one handle fails to close */
        }
      }
      openSet.clear();
    },
  };
}
