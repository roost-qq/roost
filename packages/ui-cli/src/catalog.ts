// SPDX-License-Identifier: MPL-2.0
/**
 * Single source of truth for the roost CLI command catalog.
 * `scripts/gen-commands.mjs` renders `docs/commands.json` from this module and
 * `roost audit --tests` verifies that the generated file stays in sync.
 */

export interface CliCommandTestRef {
  file: string;
  name?: string;
}

export interface CliCommandSpec {
  command: string;
  summary: string;
  usage: string;
  options: string[];
  tests: CliCommandTestRef[];
  scenarios?: string[];
}

export interface CliCommandsDocument {
  schemaVersion: 1;
  commands: CliCommandSpec[];
}

export const SCENARIO_IDS = [
  "SC-ADAPTER-QQ-001",
  "SC-ADAPTER-QQ-002",
  "SC-ADAPTER-QQ-003",
  "SC-ADAPTER-QQ-004",
  "SC-ADAPTER-QQ-005",
  "SC-ADAPTER-QQ-006",
  "SC-ADAPTER-QQ-007",
  "SC-ADAPTER-QQ-008",
  "SC-AGENT-001",
  "SC-AGENT-002",
  "SC-AGENT-003",
  "SC-AGENT-004",
  "SC-AGENT-005",
];

export const CLI_COMMANDS: readonly CliCommandSpec[] = [
  {
    command: "version",
    summary: "Print version (--json for machine-readable output)",
    usage: "roost version [--json]",
    options: ["--json"],
    tests: [{ file: "packages/cli/test/cli.test.mjs", name: "roost version --json prints name and version" }],
  },
  {
    command: "doctor",
    summary: "Check runtime environment (--json)",
    usage: "roost doctor [--json]",
    options: ["--json"],
    tests: [{ file: "packages/cli/test/cli.test.mjs", name: "roost doctor --json reports runtime environment" }],
  },
  {
    command: "echo",
    summary: "Start QQ official echo bot (env: ROOST_QQ_APP_ID, ROOST_QQ_CLIENT_SECRET)",
    usage: "roost echo [--json]",
    options: ["--json"],
    tests: [
      {
        file: "packages/cli/test/echo.test.mjs",
        name: "roost echo --json reports ROOST-E-CLI-002 when env vars are missing",
      },
      { file: "packages/cli/test/echo.test.mjs", name: "roost help lists the echo subcommand" },
    ],
  },
  {
    command: "module list",
    summary: "List installed modules (--json)",
    usage: "roost module list [--json]",
    options: ["--json"],
    tests: [{ file: "packages/cli/test/cli.test.mjs", name: "roost module list --json reports an empty module list" }],
  },
  {
    command: "module pin",
    summary: "Pin a module so cleanup keeps it (--json)",
    usage: "roost module pin <name> [--json]",
    options: ["--json"],
    tests: [
      {
        file: "packages/cli/test/deps.test.mjs",
        name: "runModulePinCli pins and unpins names declaratively and protects pinned modules",
      },
    ],
  },
  {
    command: "module unpin",
    summary: "Remove a module pin (--json)",
    usage: "roost module unpin <name> [--json]",
    options: ["--json"],
    tests: [
      {
        file: "packages/cli/test/deps.test.mjs",
        name: "runModulePinCli pins and unpins names declaratively and protects pinned modules",
      },
    ],
  },
  {
    command: "deps why",
    summary: "Show the reference chain for a module (--json)",
    usage: "roost deps why <name> [--json]",
    options: ["--json"],
    tests: [{ file: "packages/cli/test/deps.test.mjs", name: "roost deps why prints the reference chain from a lock file" }],
  },
  {
    command: "deps autoremove",
    summary: "Plan or remove orphaned modules (--dry-run, --force, --json)",
    usage: "roost deps autoremove [--dry-run] [--force] [--json]",
    options: ["--dry-run", "--force", "--json"],
    tests: [
      {
        file: "packages/cli/test/deps.test.mjs",
        name: "roost deps autoremove --dry-run reports orphans without touching the lock file",
      },
    ],
  },
  {
    command: "deps cleanup",
    summary: "Plan or remove expired installed entries (--dry-run, --force, --retention-days N, --json)",
    usage: "roost deps cleanup [--dry-run] [--force] [--retention-days <days>] [--json]",
    options: ["--dry-run", "--force", "--retention-days <days>", "--json"],
    tests: [
      {
        file: "packages/cli/test/deps.test.mjs",
        name: "roost deps cleanup --dry-run lists expired installed entries",
      },
    ],
  },
  {
    command: "pack list",
    summary: "List feature packs (--dir <dir>, --json)",
    usage: "roost pack list [--dir <dir>] [--json]",
    options: ["--dir <dir>", "--json"],
    tests: [{ file: "packages/cli/test/pack.test.mjs", name: "roost pack list --json includes pack-echo as valid" }],
  },
  {
    command: "pack inspect",
    summary: "Inspect a feature pack and check module refs (--dir <dir>, --json)",
    usage: "roost pack inspect <id> [--dir <dir>] [--json]",
    options: ["--dir <dir>", "--json"],
    tests: [
      {
        file: "packages/cli/test/pack.test.mjs",
        name: "roost pack inspect pack-echo --json includes module check results",
      },
    ],
  },
  {
    command: "test:scenario",
    summary: "Run scenario tests (--dir <dir>, --filter <id>, --json)",
    usage: "roost test:scenario [--dir <dir>] [--filter <id>] [--json]",
    options: ["--dir <dir>", "--filter <id>", "--json"],
    tests: [
      {
        file: "packages/cli/test/scenario.test.mjs",
        name: "roost test:scenario --json runs the example scenario and exits 0",
      },
    ],
    scenarios: SCENARIO_IDS,
  },
  {
    command: "audit",
    summary: "Audit tests and scenario coverage (--tests, --dir <dir>, --json)",
    usage: "roost audit --tests [--dir <dir>] [--json]",
    options: ["--tests", "--dir <dir>", "--json"],
    tests: [{ file: "packages/ui-cli/test/audit.test.mjs", name: "roost audit --tests --json passes on the repository" }],
  },
  {
    command: "run",
    summary: "Run the full QQ conversation bot (env: ROOST_QQ_*, ROOST_AI_*, --json)",
    usage: "roost run [--json]",
    options: ["--json"],
    tests: [
      {
        file: "packages/ui-cli/test/agent-cli.test.mjs",
        name: "roost run reports missing QQ configuration without network or listening",
      },
      {
        file: "packages/ui-cli/test/agent-cli.test.mjs",
        name: "roost run emits listening JSON only after readiness and cleans up on abort",
      },
    ],
  },
  {
    command: "chat",
    summary: "Interactive local terminal conversation via the shared runtime (--json)",
    usage: "roost chat [--json]",
    options: ["--json"],
    tests: [
      {
        file: "packages/ui-cli/test/agent-cli.test.mjs",
        name: "roost chat answers via local runtime and handles commands without leaking secrets",
      },
      {
        file: "packages/ui-cli/test/agent-cli.test.mjs",
        name: "roost chat reports missing AI configuration as structured error exit 1",
      },
    ],
  },
  {
    command: "serve",
    summary: "Start the local WebUI chat server over the shared runtime (--port <n>, --json)",
    usage: "roost serve [--port <n>] [--json]",
    options: ["--port <n>", "--json"],
    tests: [
      {
        file: "packages/ui-cli/test/web-cli.test.mjs",
        name: "roost serve --json emits listening on an ephemeral port and cleans up on abort",
      },
      {
        file: "packages/ui-cli/test/web-cli.test.mjs",
        name: "roost serve reports missing AI configuration as structured error exit 1 without listening",
      },
      {
        file: "packages/cli/test/cli.test.mjs",
        name: "roost serve rejects an invalid --port with ROOST-E-CLI-003 exit 2",
      },
    ],
  },
  {
    command: "sandbox",
    summary: "Run the isolated sandbox WebUI or headless protocol (fake provider, no network)",
    usage: "roost sandbox [--port <n>] [--headless] [--scenario <id|path>] [--data-dir <dir>] [--json]",
    options: ["--port <n>", "--headless", "--scenario <id|path>", "--data-dir <dir>", "--json"],
    tests: [
      {
        file: "packages/ui-cli/test/web-cli.test.mjs",
        name: "roost sandbox --headless answers line-delimited JSON commands without reading real credentials",
      },
      {
        file: "packages/ui-cli/test/web-cli.test.mjs",
        name: "roost sandbox runs a scenario by id via the same runner as test:scenario",
      },
      {
        file: "packages/ui-web/test/sandbox.test.mjs",
        name: "headless unknown, malformed and invalid commands produce structured errors and continue",
      },
    ],
    scenarios: SCENARIO_IDS,
  },
  {
    command: "help",
    summary: "Show this help",
    usage: "roost help",
    options: [],
    tests: [{ file: "packages/cli/test/echo.test.mjs", name: "roost help lists the echo subcommand" }],
  },
];

function compareCommands(a: CliCommandSpec, b: CliCommandSpec): number {
  if (a.command < b.command) return -1;
  if (a.command > b.command) return 1;
  return 0;
}

export function buildCommandsDocument(commands: readonly CliCommandSpec[] = CLI_COMMANDS): CliCommandsDocument {
  const sorted = [...commands].sort(compareCommands).map((entry) => {
    const item: CliCommandSpec = {
      command: entry.command,
      summary: entry.summary,
      usage: entry.usage,
      options: [...entry.options],
      tests: entry.tests.map((ref) => (ref.name === undefined ? { file: ref.file } : { file: ref.file, name: ref.name })),
    };
    if (entry.scenarios !== undefined) item.scenarios = [...entry.scenarios];
    return item;
  });
  return { schemaVersion: 1, commands: sorted };
}

export function renderCommandsJson(commands: readonly CliCommandSpec[] = CLI_COMMANDS): string {
  return `${JSON.stringify(buildCommandsDocument(commands), null, 2)}\n`;
}

function helpLabel(usage: string): string {
  return usage
    .replace(/^roost\s+/, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function renderHelpLines(commands: readonly CliCommandSpec[] = CLI_COMMANDS): string[] {
  const lines = [
    "roost — modular, multi-platform bot runtime",
    "",
    "Usage: roost <command> [options]",
    "",
    "Commands:",
  ];
  for (const entry of commands) {
    lines.push(`  ${helpLabel(entry.usage).padEnd(19)} ${entry.summary}`);
  }
  return lines;
}
