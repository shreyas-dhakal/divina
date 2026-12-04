import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  DEFAULT_PROMISES_PATH,
  detect,
  parseUnifiedDiff,
  validatePromiseRecord,
  readPromisesFile,
  type Match,
  type PromiseRecord,
  type PromiseStore,
} from "@getdivina/core";
import { createStore, resolveConfig, type DivinaConfig, type StoreFlags } from "@getdivina/remote-store";
import { runAnchors } from "./anchors.js";
import { reportCheck } from "./report.js";
import { runSkill } from "./skill.js";
import { runSync } from "./sync.js";

/** The version of this package, read from its own package.json (works from dist/ and from src/). */
export function cliVersion(): string {
  try {
    return String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  } catch {
    return "unknown";
  }
}

export interface IO {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Reads all of stdin. */
  stdin: () => Promise<string>;
  /** Returns the output of Git with the given args. */
  git: (args: string[]) => string;
  /** Environment for store settings. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Directory holding divina.json and relative paths. Defaults to process.cwd(). */
  cwd?: string;
  /** Prompts for approval when an interactive terminal is available. */
  confirm?: (question: string) => Promise<boolean>;
  /** Home directory for `skill install --user`. Defaults to the OS home directory. */
  home?: string;
}

export const defaultIO: IO = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  stdin: async () => {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  },
  git: (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }),
  confirm: process.stdin.isTTY && process.stdout.isTTY ? async (question) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return /^y(?:es)?$/i.test((await prompt.question(question)).trim());
    } finally {
      prompt.close();
    }
  } : undefined,
};

const HELP = `divina: check code changes against company promises (no LLM, flag-only by default)

Usage:
  divina --version                  print the CLI version
  divina init                       create PROMISES.md if missing
  divina validate [--file path]     validate a local promises file (never reads a server)
  divina list [store options]       list promises
  divina anchors suggest <id> [--root dir] [--format text|json]
                                    show ranked evidence for anchors
  divina anchors apply <id> [--root dir] [--yes]
                                    preview and merge suggested anchors into PROMISES.md
  divina check [options]            find promises a diff touches
    --diff <file|->                 read a unified diff from a file or stdin
    --base <ref>                    diff <ref>...HEAD (default: uncommitted changes vs HEAD)
    --file <path>                   local promises file (default ${DEFAULT_PROMISES_PATH})
    --format text|json              output format (default text)
    --fail-on-enforced              exit 1 if a touched promise is severity block AND enforce
    --report                        report finding metadata to the hosted project
    --report-required               report and exit 2 if reporting fails
  divina skill install --agent claude|codex|cursor|all [--user] [--force] [--dry-run]
                                    install the bundled agent skill (and print/path to inspect it)
  divina sync status [store options]  show server and local changes since the saved base
  divina sync pull [--diff|--force]    merge server business fields with repository anchors
  divina sync push [store options]    send local promises and their saved base for sync

Store options (list, check, sync). Local PROMISES.md is the default. A hosted project
is used only when asked for with --store remote, DIVINA_STORE=remote or
"store": "remote" in divina.json. A token alone never switches the store.
    --store local|remote            which store to read
    --remote-url <url>              server URL (or DIVINA_URL)
    --org <slug>                    organisation (or DIVINA_ORG)
    --project <slug>                project (or DIVINA_PROJECT)
The token comes only from DIVINA_TOKEN (or the variable named by remote.tokenEnv).
Flags override env, which overrides divina.json.
`;

const STORE_OPTIONS = {
  file: { type: "string" },
  store: { type: "string" },
  "remote-url": { type: "string" },
  org: { type: "string" },
  project: { type: "string" },
} as const;

type StoreValues = {
  file?: string;
  store?: string;
  "remote-url"?: string;
  org?: string;
  project?: string;
};

function storeConfig(values: StoreValues, io: IO): DivinaConfig {
  if (values.store !== undefined && values.store !== "local" && values.store !== "remote") {
    throw new Error('--store must be "local" or "remote"');
  }
  const flags: StoreFlags = {
    store: values.store,
    file: values.file,
    remoteUrl: values["remote-url"],
    org: values.org,
    project: values.project,
  };
  return resolveConfig(io.env ?? process.env, io.cwd ?? process.cwd(), flags);
}

function openStore(config: DivinaConfig, io: IO): PromiseStore {
  if (config.store === "remote") {
    io.err(`divina: reading promises from remote project ${config.remote.org}/${config.remote.project}\n`);
  }
  return createStore(config);
}

function redactOutput(io: IO, token?: string): IO {
  if (!token) return io;
  const redact = (text: string) => {
    const replacement = "[redacted]".includes(token) ? "" : "[redacted]";
    const safe = text.replaceAll(token, replacement);
    return safe.includes(token) ? "" : safe;
  };
  return { ...io, out: (text) => io.out(redact(text)), err: (text) => io.err(redact(text)) };
}

function hostedOnly(command: string): Error {
  return new Error(`${command} requires a remote Divina project. Set "store": "remote" in divina.json or use --store remote.`);
}

async function sync(args: string[], io: IO): Promise<number> {
  const [command, ...rest] = args;
  if (command !== "status" && command !== "pull" && command !== "push") {
    throw new Error("Usage: divina sync status|pull|push [store options]");
  }
  const { values } = parseArgs({
    args: rest,
    options: { ...STORE_OPTIONS, diff: { type: "boolean" }, force: { type: "boolean" } },
  });
  if (command !== "pull" && (values.diff || values.force)) throw new Error("--diff and --force apply only to sync pull.");
  const config = storeConfig(values, io);
  if (config.store !== "remote") throw hostedOnly("divina sync");
  io = redactOutput(io, config.remote.token);
  try {
    return await runSync(command, config, io, values);
  } catch (error) {
    io.err(`divina: ${(error as Error).message}\n`);
    return 2;
  }
}

const ICON = { block: "✗ BLOCK ", review: "⚠ REVIEW ", info: "· INFO   " } as const;

export interface Finding {
  promise: PromiseRecord;
  match: Match;
}

export const isEnforced = (p: PromiseRecord): boolean => p.severity === "block" && p.enforce === true;

export function renderText(findings: Finding[]): string {
  if (findings.length === 0) return "No promises touched by this change.\n";
  const enforced = findings.filter((f) => isEnforced(f.promise)).length;
  const lines = [
    `Touches ${findings.length} promise${findings.length === 1 ? "" : "s"}` +
      (enforced ? ` (${enforced} enforced)` : "") +
      "\n",
  ];
  for (const { promise: p, match } of findings) {
    lines.push(`${ICON[p.severity]} ${p.id}${isEnforced(p) ? " [enforced]" : ""}: ${p.promise}`);
    lines.push(`           source: ${p.source}${p.owner ? `   owner: ${p.owner}` : ""}`);
    for (const r of match.reasons) {
      lines.push(`           why: ${r.kind} "${r.anchor}" in ${r.path}${r.line ? `: ${r.line.trim()}` : ""}`);
    }
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

export function renderJson(findings: Finding[]): string {
  return (
    JSON.stringify(
      {
        touched: findings.map(({ promise: p, match }) => ({
          id: p.id,
          promise: p.promise,
          severity: p.severity,
          source: p.source,
          owner: p.owner ?? null,
          enforce: p.enforce === true,
          reasons: match.reasons,
        })),
        enforcedCount: findings.filter((f) => isEnforced(f.promise)).length,
      },
      null,
      2,
    ) + "\n"
  );
}

async function check(args: string[], io: IO): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      ...STORE_OPTIONS,
      diff: { type: "string" },
      base: { type: "string" },
      format: { type: "string", default: "text" },
      "fail-on-enforced": { type: "boolean", default: false },
      report: { type: "boolean" },
      "report-required": { type: "boolean" },
    },
  });
  if (values.format !== "text" && values.format !== "json") {
    io.err(`--format must be "text" or "json"\n`);
    return 2;
  }
  const config = storeConfig(values, io);
  const reporting = values.report || values["report-required"];
  if (reporting && config.store !== "remote") throw hostedOnly("divina check --report");
  if (config.store === "remote") io = redactOutput(io, config.remote.token);
  try {
    let patch: string;
    if (values.diff === "-") patch = await io.stdin();
    else if (values.diff) patch = await readFile(values.diff, "utf8");
    else patch = io.git(values.base ? ["diff", `${values.base}...HEAD`] : ["diff", "HEAD"]);

    const promises = await openStore(config, io).list();
    const matches = detect(promises, parseUnifiedDiff(patch));
    const byId = new Map(promises.map((p) => [p.id, p]));
    const findings: Finding[] = matches.map((match) => ({ match, promise: byId.get(match.promiseId)! }));

    io.out(values.format === "json" ? renderJson(findings) : renderText(findings));
    if (reporting && config.store === "remote") {
      try {
        await reportCheck(findings, config.remote, io);
      } catch (error) {
        io.err(`divina: could not report finding: ${(error as Error).message}\n`);
        if (values["report-required"]) return 2;
      }
    }
    return values["fail-on-enforced"] && findings.some((f) => isEnforced(f.promise)) ? 1 : 0;
  } catch (error) {
    io.err(`divina: ${(error as Error).message}\n`);
    return 2;
  }
}

export const PROMISES_TEMPLATE = `# Promises

What this software has promised customers and regulators. Divina checks code
changes against the promises below. Format: docs/promises-format.md in the
Divina repo.

<!--
Copy this block, remove the comment markers, and edit it.

## refund-window-annual
- promise: Annual plans can be refunded pro rata within 30 days
- value: refund_window_days = 30
- scope: plan = annual
- source: Terms of Service §4.2; Acme contract, clause 7.1
- severity: block
- owner: legal
- anchors:
  - files: src/billing/**
  - literals: 30 near refund|window
  - ignore: **/*.test.ts
-->
`;

async function init(io: IO): Promise<number> {
  if (existsSync(DEFAULT_PROMISES_PATH)) {
    io.out(`${DEFAULT_PROMISES_PATH} already exists; left unchanged.\n`);
  } else {
    await writeFile(DEFAULT_PROMISES_PATH, PROMISES_TEMPLATE);
    io.out(`Created ${DEFAULT_PROMISES_PATH}.\n`);
  }
  io.out(`
Next:
  1. Add promises to ${DEFAULT_PROMISES_PATH} (one "## id" section each) and run: divina validate
  2. Register the MCP server so your agent can read them: npx -y @getdivina/mcp
     (Claude Code, Codex and Cursor setup: https://github.com/shreyas-dhakal/divina/blob/main/docs/agents/README.md)
  3. Install the agent skill: divina skill install --agent claude   (or codex, cursor, all)
  4. Try it: divina check            (checks your uncommitted changes)
`);
  return 0;
}

async function validate(args: string[], io: IO): Promise<number> {
  const { values } = parseArgs({ args, options: { file: { type: "string" } } });
  const path = values.file ?? DEFAULT_PROMISES_PATH;
  try {
    const configured = resolveConfig(io.env ?? process.env, io.cwd ?? process.cwd());
    if (configured.store === "remote") {
      io.err("divina: validate only checks the local file; promises on the server are not validated\n");
    }
  } catch {
    // Incomplete or invalid remote settings do not matter to a local-file check.
  }
  const { promises, errors } = await readPromisesFile(path);
  if (errors.length) {
    io.err(errors.join("\n") + `\n${errors.length} error${errors.length === 1 ? "" : "s"}\n`);
    return 1;
  }
  io.out(`${path}: ${promises.length} promise${promises.length === 1 ? "" : "s"}, valid.\n`);
  return 0;
}

async function list(args: string[], io: IO): Promise<number> {
  const { values } = parseArgs({ args, options: STORE_OPTIONS });
  const promises = await openStore(storeConfig(values, io), io).list();
  if (promises.length === 0) io.out("No promises.\n");
  for (const p of promises) {
    io.out(`${ICON[p.severity]} ${p.id}${isEnforced(p) ? " [enforced]" : ""}: ${p.promise}  (${p.source})\n`);
  }
  return 0;
}

/** Runs the CLI. Returns the process exit code: 0 ok, 1 check/validation failure, 2 usage or runtime error. */
export async function run(argv: string[], io: IO = defaultIO): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "init":
        return await init(io);
      case "validate":
        return await validate(rest, io);
      case "list":
        return await list(rest, io);
      case "check":
        return await check(rest, io);
      case "sync":
        return await sync(rest, io);
      case "anchors":
        return await runAnchors(rest, io);
      case "skill":
        return await runSkill(rest, io);
      case "--version":
      case "-v":
      case "version":
        io.out(`${cliVersion()}\n`);
        return 0;
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.out(HELP);
        return 0;
      default:
        io.err(`Unknown command "${cmd}"\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    redactOutput(io, (io.env ?? process.env).DIVINA_TOKEN).err(`divina: ${(e as Error).message}\n`);
    return 2;
  }
}
