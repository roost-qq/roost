// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/host-node — Host API implementation for the Node shell (host-node).
 * This is the only package that imports node:* filesystem/crypto/os/sqlite primitives directly.
 */
export { resolveDataPath } from "./paths.js";
export { createNodeSql, type NodeSqlOptions, type NodeSqlRuntime } from "./sql.js";
export {
  createNodeHost,
  createNodeHostRuntime,
  type NodeHost,
  type NodeHostOptions,
  type NodeHostRuntime,
} from "./runtime.js";
export { hostNodeModule, type HostNodeModuleConfig } from "./module.js";
export type { HostDatabase, HostFs, HostPlatform, HostSql } from "@roost/sdk";
