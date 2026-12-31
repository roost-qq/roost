// SPDX-License-Identifier: MPL-2.0
/**
 * `roost serve` and `roost sandbox` command implementations.
 * `serve` runs the WebUI over the same runtime assembly as `chat`; `sandbox`
 * runs a fully isolated host (fake provider, isolated data dir, no real
 * credentials) with a WebUI or a headless line-delimited JSON protocol.
 * Exit codes: 2 for usage errors (in `@roost/cli`), 1 for config/startup
 * failure or a failed startup `--scenario`, 0 for graceful shutdown.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  parseScenarioYaml,
  runScenario,
  type ScenarioDiffEntry,
  type ScenarioDocument,
  type ScenarioModuleFactory,
} from "@roost/test-kit";
import {
  createRoostRuntime,
  loadRuntimeConfig,
  type ResolvedRuntimeConfig,
  type RoostRuntime,
} from "@roost/runtime";
import {
  createSandboxHeadless,
  createSandboxSession,
  createUiWebServer,
  UiWebError,
  type SandboxScenarioInfo,
  type SandboxScenarioResultPayload,
  type SandboxScript,
  type SandboxServerTools,
  type SandboxSession,
} from "@roost/ui-web";

export const DEFAULT_SERVE_PORT = 8787;
export const SCENARIO_ERROR_NOT_FOUND = "ROOST-E-SANDBOX-001";
export const SCENARIO_ERROR_RUN = "ROOST-E-SANDBOX-004";

export interface WebCliOptions {
  json?: boolean;
  port?: number;
  env?: Record<string, string | undefined>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  logger?: (line: string) => void;
  signal?: AbortSignal;
  handleSignals?: boolean;
}

export interface ServeCommandOptions extends WebCliOptions {
  createRuntime?: (config: ResolvedRuntimeConfig, logger: (line: string) => void) => Promise<RoostRuntime>;
  serverFactory?: (runtime: RoostRuntime, logger: (line: string) => void) => Promise<{ close(): Promise<void>; url: string; port: number }>;
}

export interface SandboxCommandOptions extends WebCliOptions {
  headless?: boolean;
  scenario?: string;
  dataDir?: string;
  script?: SandboxScript;
  lines?: readonly string[];
  scenarioTools?: SandboxServerTools;
  scenarioModules?: Record<string, ScenarioModuleFactory>;
  scenariosDir?: string;
  cwd?: string;
}

interface IoWriters {
  writeOut: (text: string) => void;
  writeErr: (text: string) => void;
}

function makeWriters(options: WebCliOptions): IoWriters {
  return {
    writeOut: options.stdout ?? ((text: string) => { process.stdout.write(text); }),
    writeErr: options.stderr ?? ((text: string) => { process.stderr.write(text); }),
  };
}

function envSecrets(options: WebCliOptions): string[] {
  const env = options.env ?? process.env;
  return [env.ROOST_AI_API_KEY, env.ROOST_QQ_CLIENT_SECRET].filter((v): v is string => typeof v === "string" && v.length > 0);
}

function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join("***");
  }
  return out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");
}

function resolveLogger(options: WebCliOptions): (line: string) => void {
  if (options.logger) return options.logger;
  const writeErr = makeWriters(options).writeErr;
  return (line: string) => writeErr(`${line}\n`);
}

function reportFailure(error: unknown, options: WebCliOptions, io: IoWriters): number {
  const record = error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof record?.code === "string" ? record.code : "ROOST-E-RUNTIME-003";
  const raw = typeof record?.message === "string" ? record.message : String(error);
  const message = scrub(raw, envSecrets(options));
  io.writeErr(options.json === true ? `${JSON.stringify({ ok: false, error: { code, message } })}\n` : `${message}\n`);
  return 1;
}

function waitForSignals(options: WebCliOptions): Promise<void> {
  if (options.signal?.aborted) return Promise.resolve();
  return new Promise((resolveWait) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      options.signal?.removeEventListener("abort", finish);
      resolveWait();
    };
    if (options.handleSignals !== false) {
      process.on("SIGINT", finish);
      process.on("SIGTERM", finish);
    }
    options.signal?.addEventListener("abort", finish, { once: true });
  });
}

interface ServeServerLike {
  close(): Promise<void>;
  url: string;
  port: number;
}

async function createServeServer(
  runtime: RoostRuntime,
  options: ServeCommandOptions,
  logger: (line: string) => void,
): Promise<ServeServerLike> {
  if (options.serverFactory !== undefined) return options.serverFactory(runtime, logger);
  return createUiWebServer({ runtime, port: options.port ?? DEFAULT_SERVE_PORT, logger });
}

function reportServeListenFailure(error: unknown, runtime: RoostRuntime, options: ServeCommandOptions, io: IoWriters): void {
  void runtime.dispose().catch(() => {});
  const message = scrub(error instanceof Error ? error.message : String(error), envSecrets(options));
  io.writeErr(options.json === true
    ? `${JSON.stringify({ ok: false, error: { code: "ROOST-E-WEB-009", message } })}\n`
    : `roost serve: ${message}\n`);
}

export async function runServeCommand(options: ServeCommandOptions = {}): Promise<number> {
  const io = makeWriters(options);
  let config: ResolvedRuntimeConfig;
  try {
    config = loadRuntimeConfig({ env: options.env ?? process.env, mode: "local" });
  } catch (error) {
    return reportFailure(error, options, io);
  }
  const logger = resolveLogger(options);
  let runtime: RoostRuntime;
  try {
    runtime = options.createRuntime ? await options.createRuntime(config, logger) : await createRoostRuntime({ config, logger });
  } catch (error) {
    return reportFailure(error, options, io);
  }
  let server: ServeServerLike;
  try {
    server = await createServeServer(runtime, options, logger);
  } catch (error) {
    reportServeListenFailure(error, runtime, options, io);
    return 1;
  }
  if (options.json === true) {
    io.writeOut(`${JSON.stringify({ ok: true, event: "listening", mode: "web", url: server.url, summary: runtime.summary })}\n`);
  } else {
    io.writeOut(`roost serve: listening on ${server.url}\n`);
  }
  await waitForSignals(options);
  await server.close();
  await runtime.dispose();
  return 0;
}

function isYamlName(name: string): boolean {
  return name.endsWith(".yaml") || name.endsWith(".yml");
}

function collectYamlFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) files.push(...collectYamlFiles(full));
    else if (isYamlName(name)) files.push(full);
  }
  return files;
}

export interface ScenarioToolsOptions {
  dir?: string;
  cwd?: string;
  modules?: Record<string, ScenarioModuleFactory>;
}

/**
 * Scenario discovery/runner for the sandbox: the same parser and runner as
 * `roost test:scenario` (via `@roost/test-kit`), with dynamic directory
 * discovery — no hardcoded scenario ids.
 */
export function createScenarioTools(options: ScenarioToolsOptions = {}): SandboxServerTools & { dir: string } {
  const dir = resolve(options.cwd ?? process.cwd(), options.dir ?? "scenarios");
  const parseFile = (file: string): { scenario: ScenarioDocument; path: string } => {
    const display = relative(dir, file).replace(/\\/g, "/");
    return { scenario: parseScenarioYaml(readFileSync(file, "utf8"), display), path: display };
  };
  const listFiles = (): string[] => {
    try {
      return collectYamlFiles(dir);
    } catch {
      return [];
    }
  };
  const list = (): Array<{ id: string; title?: string; path: string }> => {
    const found: Array<{ id: string; title?: string; path: string }> = [];
    for (const file of listFiles()) {
      try {
        const { scenario, path } = parseFile(file);
        const id = typeof scenario.id === "string" ? scenario.id : "";
        if (id.length === 0) continue;
        found.push({ id, ...(typeof scenario.title === "string" ? { title: scenario.title } : {}), path });
      } catch {
        /* unparseable scenario files are skipped by the lister */
      }
    }
    return found;
  };
  const resolveScenarioByPath = (path: string): string => {
    const candidate = resolve(dir, path);
    if (candidate.startsWith(dir + sep)) return candidate;
    if (candidate === dir) return candidate;
    throw new UiWebError(SCENARIO_ERROR_NOT_FOUND, "scenario path escapes the scenario directory");
  };
  const resolveScenarioById = (id: string): string => {
    const match = list().find((entry) => entry.id === id);
    if (match !== undefined) return resolve(dir, match.path);
    throw new UiWebError(SCENARIO_ERROR_NOT_FOUND, `scenario not found: ${id}`);
  };
  const resolveScenarioFile = (ref: { id?: string; path?: string }): string => {
    if (ref.path !== undefined) return resolveScenarioByPath(ref.path);
    if (ref.id !== undefined) return resolveScenarioById(ref.id);
    throw new UiWebError(SCENARIO_ERROR_NOT_FOUND, "scenario run requires id or path");
  };
  const parseScenarioFile = (file: string): ScenarioDocument => {
    try {
      return parseFile(file).scenario;
    } catch (error) {
      throw new UiWebError(SCENARIO_ERROR_NOT_FOUND, `scenario cannot be parsed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const runParsed = async (scenario: ScenarioDocument): Promise<ScenarioDiffEntry[]> => {
    try {
      const result = await runScenario(scenario, { modules: options.modules ?? {} });
      return result.diff;
    } catch (error) {
      throw new UiWebError(SCENARIO_ERROR_RUN, `scenario execution failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const runOne = async (ref: { id?: string; path?: string }): Promise<{ id: string; ok: boolean; title?: string; diff: ScenarioDiffEntry[] }> => {
    const scenario = parseScenarioFile(resolveScenarioFile(ref));
    const diff = await runParsed(scenario);
    return {
      id: String(scenario.id),
      ok: diff.length === 0,
      ...(typeof scenario.title === "string" ? { title: scenario.title } : {}),
      diff,
    };
  };
  return {
    dir,
    listScenarios: list,
    runScenario: runOne,
  };
}

function linesSource(lines: readonly string[]): { start(onLine: (line: string) => void, onEnd: () => void): void; close(): void } {
  return {
    start(onLine, onEnd) {
      queueMicrotask(() => {
        for (const line of lines) onLine(line);
        onEnd();
      });
    },
    close() {},
  };
}

function stdinSource(): { start(onLine: (line: string) => void, onEnd: () => void): void; close(): void } {
  const buffer: string[] = [];
  let onLine: (line: string) => void = () => {};
  let onEnd: () => void = () => {};
  let ended = false;
  const flush = (): void => {
    let combined = buffer.join("");
    buffer.length = 0;
    let index = combined.indexOf("\n");
    while (index !== -1) {
      onLine(combined.slice(0, index));
      combined = combined.slice(index + 1);
      index = combined.indexOf("\n");
    }
    if (combined.length > 0) buffer.push(combined);
  };
  const handleEnd = (): void => {
    if (ended) return;
    ended = true;
    flush();
    if (buffer.length > 0) {
      onLine(buffer.join(""));
      buffer.length = 0;
    }
    onEnd();
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer.push(chunk);
    flush();
  });
  process.stdin.on("end", handleEnd);
  process.stdin.on("close", handleEnd);
  return {
    start(lineHandler, endHandler) {
      onLine = lineHandler;
      onEnd = endHandler;
    },
    close() {
      process.stdin.pause();
    },
  };
}

interface SandboxToolBox {
  listScenarios(): SandboxScenarioInfo[];
  runScenario(ref: { id?: string; path?: string }): Promise<SandboxScenarioResultPayload>;
}

function bindScenarioTools(tools: SandboxServerTools): SandboxToolBox {
  const run = tools.runScenario;
  return {
    listScenarios: () => tools.listScenarios?.() ?? [],
    runScenario: (ref) => {
      if (run === undefined) throw new UiWebError(SCENARIO_ERROR_NOT_FOUND, "scenario runner is not available");
      return run(ref);
    },
  };
}

/**
 * Runs the startup `--scenario` (id or path). Returns whether it succeeded:
 * a thrown error or a failed scenario (`result.ok === false`) counts as
 * failure, which the caller turns into a non-zero exit code.
 */
async function runStartupScenario(
  tools: SandboxToolBox,
  scenario: string,
  options: SandboxCommandOptions,
  io: IoWriters,
): Promise<boolean> {
  try {
    const isId = tools.listScenarios().some((entry) => entry.id === scenario);
    const result = await tools.runScenario(isId ? { id: scenario } : { path: scenario });
    io.writeOut(`${JSON.stringify({ ok: true, event: "scenario", result })}\n`);
    return result.ok !== false;
  } catch (error) {
    const payload = error instanceof UiWebError
      ? { ok: false, event: "scenario", error: { code: error.code, message: error.message } }
      : { ok: false, event: "scenario", error: { code: SCENARIO_ERROR_RUN, message: scrub(error instanceof Error ? error.message : String(error), envSecrets(options)) } };
    io.writeOut(`${JSON.stringify(payload)}\n`);
    return false;
  }
}

async function runSandboxHeadless(session: SandboxSession, tools: SandboxToolBox, options: SandboxCommandOptions, io: IoWriters): Promise<number> {
  const source = options.lines !== undefined ? linesSource(options.lines) : stdinSource();
  const headless = createSandboxHeadless({ session, output: io.writeOut, input: source, scenarios: { list: tools.listScenarios, run: tools.runScenario } });
  await headless.run();
  return 0;
}

interface SandboxUiRun {
  session: SandboxSession;
  tools: SandboxToolBox;
  options: SandboxCommandOptions;
  io: IoWriters;
  logger: (line: string) => void;
}

async function runSandboxWebUi(input: SandboxUiRun): Promise<number> {
  const { session, tools, options, io, logger } = input;
  const server = await createUiWebServer({
    runtime: session.runtime,
    port: options.port ?? DEFAULT_SERVE_PORT,
    mode: "sandbox",
    logger,
    sandbox: { listScenarios: tools.listScenarios, runScenario: tools.runScenario },
  });
  if (options.json === true) {
    io.writeOut(`${JSON.stringify({ ok: true, event: "listening", mode: "sandbox", url: server.url, dataDir: session.dataDir })}\n`);
  } else {
    io.writeOut(`roost sandbox: listening on ${server.url}\n`);
  }
  await waitForSignals(options);
  await server.close();
  return 0;
}

export async function runSandboxCommand(options: SandboxCommandOptions = {}): Promise<number> {
  const io = makeWriters(options);
  const logger = resolveLogger(options);
  const tools = bindScenarioTools(options.scenarioTools ?? createScenarioTools({ dir: options.scenariosDir, cwd: options.cwd, modules: options.scenarioModules }));
  let session: SandboxSession;
  try {
    session = await createSandboxSession({ dataDir: options.dataDir, script: options.script, logger });
  } catch (error) {
    return reportFailure(error, options, io);
  }
  try {
    const scenarioOk = options.scenario === undefined
      ? true
      : await runStartupScenario(tools, options.scenario, options, io);
    if (options.headless === true) {
      const headlessCode = await runSandboxHeadless(session, tools, options, io);
      return scenarioOk ? headlessCode : 1;
    }
    const webCode = await runSandboxWebUi({ session, tools, options, io, logger });
    return scenarioOk ? webCode : 1;
  } finally {
    await session.dispose();
  }
}
