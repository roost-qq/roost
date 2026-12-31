// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/test-kit — in-memory test doubles, scenario parser re-exports and runner.
 */
export { createVirtualClock, type VirtualClock } from "./clock.js";
export {
  createTestHost,
  type HostEvent,
  type TestHost,
  type TestHostModule,
  type TestHostOptions,
} from "./host.js";
export {
  createSandboxAdapter,
  type SandboxAdapter,
  type SandboxAdapterOptions,
  type SandboxBot,
  type SandboxConfig,
  type SandboxInstallOptions,
} from "./sandbox.js";
export {
  createSandboxHub,
  type HubC2CInput,
  type HubGroupAtInput,
  type SandboxAccountSpec,
  type SandboxHub,
  type SandboxHubOptions,
} from "./hub.js";
export {
  createDeferred,
  createFaultyKv,
  createPartialInstallModule,
  neverSettles,
  type Deferred,
  type FaultyKv,
  type FaultyKvCall,
  type FaultyKvOptions,
  type KvFaultOp,
  type PartialInstallModule,
  type PartialInstallOptions,
} from "./faults.js";
export {
  createFakeLlm,
  type FakeLlm,
  type FakeLlmRequest,
  type FakeLlmResponse,
  type FakeLlmScript,
} from "./fake-llm.js";
export {
  DEFAULT_APP_ID,
  DEFAULT_PLATFORM,
  makeC2C,
  makeGroupAt,
  makeMessage,
  type C2CInput,
  type GroupAtInput,
} from "./fixtures.js";
export {
  ScenarioParseError,
  parseScenarioYaml,
  validateScenarioExpect,
  type ScenarioDocument,
  type ScenarioExpectation,
  type ScenarioExpectedReply,
  type ScenarioGiven,
  type ScenarioMessageEvent,
  type ScenarioModuleEntry,
} from "@roost/scenario-core";
export {
  createMemorySessionService,
  type MemorySessionOptions,
} from "./memory-session.js";
export {
  createScriptedAiChat,
  type ScriptedAiCall,
  type ScriptedAiChatService,
  type ScriptedAiOptions,
  type ScriptedAiScript,
  type ScriptedAiScriptEntry,
} from "./scripted-ai.js";
export {
  diffReplies,
  parseModuleEntries,
  runScenario,
  type RunScenarioOptions,
  type ScenarioDiffEntry,
  type ScenarioModuleFactory,
  type ScenarioModuleSpec,
  type ScenarioResult,
} from "./runner.js";
