// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/filestore — content-addressed file storage module implementing `files.store@1`.
 * Pure L1 module (zero `node:*` imports); blobs go through `FileStoreBackend`, metadata via `host.sql`.
 * Contract frozen in ADR-0006 and rule R-010.
 */
import type { Context, ModuleDefinition } from "@roost/kernel";
import { CONTRACTS, FileStoreError, FILE_ERROR_CODES } from "@roost/sdk";
import type { FilesStoreModuleConfig, HostApi } from "@roost/sdk";
import { createFileStore } from "./store.js";
export { createFileStore } from "./store.js";
export type { FileStore, FileStoreOptions } from "./store.js";
export { DEFAULT_KIND_POLICIES } from "./config.js";
export { FILESTORE_SCHEMA_VERSION } from "./db.js";
export { KNOWN_KINDS } from "@roost/sdk";
export type { FileStoreBackend, FilesStoreService, FileRef, FileKind, PutOptions, StoreStats } from "@roost/sdk";
/** Kernel module providing `files.store@1` (R-007 atomic registration and rollback). */
export const filesStoreModule: ModuleDefinition<FilesStoreModuleConfig> = {
  name: "filestore",
  inject: [CONTRACTS.host],
  apply(rawCtx, config = {}) {
    const ctx = rawCtx as Context;
    const host = ctx.get<HostApi>(CONTRACTS.host);
    if (!host) throw new FileStoreError(FILE_ERROR_CODES.IO_ERROR, "filestore: missing host@1 service");
    if (ctx.has(CONTRACTS.filesStore)) {
      throw new FileStoreError(FILE_ERROR_CODES.INVALID_INPUT, "filestore: files.store@1 service is already registered");
    }
    const store = createFileStore({ ...config, host });
    const removeService = ctx.provide(CONTRACTS.filesStore, store);
    let disposed = false;
    return async () => {
      if (disposed) return;
      disposed = true;
      removeService();
      await store.dispose();
    };
  },
};
