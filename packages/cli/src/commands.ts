import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import {
  DEFAULT_PROMISES_PATH,
  createLocalStore,
  detect,
  parseUnifiedDiff,
  validatePromiseRecord,
  type Match,
  type PromiseRecord,
} from "@divina/core";

export interface IO {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Reads all of stdin. */
  stdin: () => Promise<string>;
  /** Returns the output of `git diff` with the given args. */
  git: (args: string[]) => string;
}

export const defaultIO: IO = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  stdin: async () => {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  },
  git: (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }),
};

const HELP = `divina: check code changes against company promises (no LLM, flag-only by default)

Usage:
  divina init                       create .divina/promises.json if missing
  divina validate [--file path]     validate the promises file
  divina list [--file path]         list promises
  divina check [options]            find promises a diff touches
    --diff <file|->                 read a unified diff from a file or stdin
    --base <ref>                    diff <ref>...HEAD (default: uncommitted changes vs HEAD)
    --file <path>                   promises file (default ${DEFAULT_PROMISES_PATH})
    --format text|json              output format (default text)
    --fail-on-enforced              exit 1 if a touched promise is severity block AND enforce
`;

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
      diff: { type: "string" },
      base: { type: "string" },
      file: { type: "string" },
      format: { type: "string", default: "text" },
      "fail-on-enforced": { type: "boolean", default: false },
    },
  });
  if (values.format !== "text" && values.format !== "json") {
    io.err(`--format must be "text" or "json"\n`);
    return 2;
  }
  let patch: string;
  if (values.diff === "-") patch = await io.stdin();
  else if (values.diff) patch = await readFile(values.diff, "utf8");
  else patch = io.git(values.base ? ["diff", `${values.base}...HEAD`] : ["diff", "HEAD"]);

  const promises = await createLocalStore(values.file).list();
  const matches = detect(promises, parseUnifiedDiff(patch));
  const byId = new Map(promises.map((p) => [p.id, p]));
  const findings: Finding[] = matches.map((match) => ({ match, promise: byId.get(match.promiseId)! }));

  io.out(values.format === "json" ? renderJson(findings) : renderText(findings));
  return values["fail-on-enforced"] && findings.some((f) => isEnforced(f.promise)) ? 1 : 0;
}

async function init(io: IO): Promise<number> {
  if (existsSync(DEFAULT_PROMISES_PATH)) {
    io.out(`${DEFAULT_PROMISES_PATH} already exists; left unchanged.\n`);
  } else {
    await mkdir(dirname(DEFAULT_PROMISES_PATH), { recursive: true });
    await writeFile(DEFAULT_PROMISES_PATH, "[]\n");
    io.out(`Created ${DEFAULT_PROMISES_PATH}.\n`);
  }
  io.out(`
Next:
  1. Add promises to ${DEFAULT_PROMISES_PATH} (provisional format; PROMISES.md comes later).
  2. Register the MCP server so your agent can read them: see packages/mcp/README.md
  3. Install the agent skill: see skills/divina/SKILL.md and docs/agents/README.md
  4. Try it: divina check            (checks your uncommitted changes)
`);
  return 0;
}

async function validate(args: string[], io: IO): Promise<number> {
  const { values } = parseArgs({ args, options: { file: { type: "string" } } });
  const path = values.file ?? DEFAULT_PROMISES_PATH;
  let data: unknown;
  try {
    data = JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    io.err(`${path}: ${(e as Error).message}\n`);
    return 1;
  }
  if (!Array.isArray(data)) {
    io.err(`${path}: must contain a JSON array of promises\n`);
    return 1;
  }
  const errors: string[] = [];
  const seen = new Set<string>();
  data.forEach((raw, i) => {
    try {
      const rec = validatePromiseRecord(raw, `${path}[${i}]`);
      if (seen.has(rec.id)) errors.push(`${path}[${i}]: duplicate promise id "${rec.id}"`);
      seen.add(rec.id);
    } catch (e) {
      errors.push((e as Error).message);
    }
  });
  if (errors.length) {
    io.err(errors.join("\n") + `\n${errors.length} error${errors.length === 1 ? "" : "s"}\n`);
    return 1;
  }
  io.out(`${path}: ${data.length} promise${data.length === 1 ? "" : "s"}, valid.\n`);
  return 0;
}

async function list(args: string[], io: IO): Promise<number> {
  const { values } = parseArgs({ args, options: { file: { type: "string" } } });
  const promises = await createLocalStore(values.file).list();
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
    io.err(`divina: ${(e as Error).message}\n`);
    return 2;
  }
}
