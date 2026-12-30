// SPDX-License-Identifier: MPL-2.0
/**
 * Storage contracts: namespace/key/value service (`storage.kv@1`).
 * Values are UTF-8 strings; callers serialize structured data themselves.
 */
export interface StorageKvService {
  get(namespace: string, key: string): Promise<string | undefined>;
  set(namespace: string, key: string, value: string): Promise<void>;
  delete(namespace: string, key: string): Promise<boolean>;
  list(namespace: string, prefix?: string): Promise<Array<{ key: string; value: string }>>;
  clear(namespace?: string): Promise<void>;
  close(): Promise<void>;
}

export interface StorageKvConfig {
  file?: string;
  busyTimeoutMs?: number;
}
