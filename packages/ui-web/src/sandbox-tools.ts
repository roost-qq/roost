// SPDX-License-Identifier: MPL-2.0
/**
 * Sandbox scenario tool contracts injected into `createUiWebServer` (mode
 * "sandbox"). The server stays decoupled from `@roost/test-kit`; the CLI layer
 * supplies a runner backed by the same parser/runner as `roost test:scenario`.
 */
export interface SandboxScenarioInfo {
  id: string;
  title?: string;
  path: string;
}

export interface SandboxScenarioResultPayload {
  id: string;
  ok: boolean;
  title?: string;
  diff?: unknown[];
}

export interface SandboxServerTools {
  listScenarios?(): SandboxScenarioInfo[];
  runScenario?(ref: { id?: string; path?: string }): Promise<SandboxScenarioResultPayload>;
}
