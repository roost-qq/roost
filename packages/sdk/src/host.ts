// SPDX-License-Identifier: MPL-2.0
/**
 * Host API contracts (`host@1`): the boundary between modules and shells.
 * L1 modules reach platform capabilities only through this shape.
 */
export interface HostDatabase {
  exec(sql: string): void;
  run(sql: string, params?: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[];
  close(): void;
  readonly closed?: boolean;
}

export interface HostSql {
  open(file: string): HostDatabase;
}

export interface HostPlatform {
  os: string;
  arch: string;
  node: string;
  runtime?: string;
}

export interface HostFs {
  readText(file: string): Promise<string>;
  writeText(file: string, text: string): Promise<void>;
  exists(file: string): Promise<boolean>;
  mkdirp(dir: string): Promise<void>;
}

/** Minimal Host API provided by a shell as the `host@1` service. */
export interface HostApi {
  readonly platform: HostPlatform;
  readonly dataDir: string;
  now(): number;
  uuid(): string;
  sha256(data: string | Uint8Array): string;
  readonly fs: HostFs;
  readonly sql: HostSql;
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
  sleep(ms: number): Promise<void>;
}
