// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/runtime — shared runtime configuration and assembly for CLI, WebUI
 * and sandbox hosts.
 */
export { RuntimeError, isRuntimeError, type RuntimeErrorCode } from "./errors.js";
export {
  DEFAULT_CHAT_BOT_ID,
  DEFAULT_DATA_DIR_LABEL,
  DEFAULT_READY_TIMEOUT_MS,
  RUNTIME_ENV_KEYS,
  buildRuntimeSummary,
  loadRuntimeConfig,
  type AdapterId,
  type AiRuntimeConfig,
  type FaceImagesMode,
  type FaceImagesRuntimeConfig,
  type LoadRuntimeConfigInput,
  type QqRuntimeConfig,
  type ResolvedRuntimeConfig,
  type RuntimeConfigOverrides,
  type RuntimeConfigSummary,
  type RuntimeMode,
} from "./config.js";
export {
  LOCAL_ADAPTER_SERVICE,
  QQ_ADAPTER_SERVICE,
  RUNTIME_DB_FILE,
  createRoostRuntime,
  type CreateRoostRuntimeOptions,
  type RoostRuntime,
  type RoostRuntimeStatus,
  type RuntimeLocalBridge,
} from "./runtime.js";
export type { LocalAdapter, LocalInboundInput } from "@roost/adapter-local";
