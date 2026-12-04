import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { IO } from "./commands.js";

/**
 * `divina skill`: install the Divina agent skill that is bundled in this package, so someone who
 * only has the npm package (no repository checkout) can set it up. Placements follow docs/agents:
 *   Claude Code  .claude/skills/divina/SKILL.md   + a line in CLAUDE.md
 *   Codex        .agents/skills/divina/SKILL.md   + a line in AGENTS.md
 *   Cursor       .cursor/rules/divina.mdc         + a line in AGENTS.md   (Cursor has no skill loader)
 */

const AGENTS = ["claude", "codex", "cursor"] as const;
type Agent = (typeof AGENTS)[number];

const INSTRUCTION_MARKER = "Check Divina promises before and after changes";

interface Target {
  /** Path of the installed file, relative to the project (or home for --user). */
  file: string;
  /** File that gets the one-line instruction (project scope only). */
  instructionFile: string;
  instruction: string;
  /** Home-relative path for --user, when the agent supports it. */
  userFile?: string;
}

const TARGETS: Record<Agent, Target> = {
  claude: {
    file: join(".claude", "skills", "divina", "SKILL.md"),
    userFile: join(".claude", "skills", "divina", "SKILL.md"),
    instructionFile: "CLAUDE.md",
    instruction: `- ${INSTRUCTION_MARKER} (see the divina skill).`,
  },
  codex: {
    file: join(".agents", "skills", "divina", "SKILL.md"),
    instructionFile: "AGENTS.md",
    instruction: `- ${INSTRUCTION_MARKER} (see the divina skill).`,
  },
  cursor: {
    file: join(".cursor", "rules", "divina.mdc"),
    instructionFile: "AGENTS.md",
    instruction: `- ${INSTRUCTION_MARKER}.`,
  },
};

export const SKILL_USAGE = `Usage:
  divina skill install --agent claude|codex|cursor|all [--user] [--force] [--dry-run] [--no-instruction]
  divina skill print                 print the bundled SKILL.md
  divina skill path                  print where the bundled SKILL.md is

install writes the skill into the current project (or your home directory with --user, Claude
Code only) and adds one instruction line to CLAUDE.md / AGENTS.md. It never overwrites a file
that differs unless you pass --force, and it is safe to run twice. Use --dry-run to preview.
`;

/** Where the skill ships: packages/cli/skill/ in a build or the npm package, else the repo's skills/ folder. */
export function bundledSkillPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "..", "skill", "SKILL.md"), join(here, "..", "..", "..", "skills", "divina", "SKILL.md")];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error(`the bundled skill was not found (looked in: ${candidates.join(", ")})`);
  return found;
}

async function readSkill(): Promise<string> {
  return (await readFile(bundledSkillPath(), "utf8")).replace(/\r\n/g, "\n");
}

/** Cursor rules are .mdc files with their own frontmatter: drop the skill's frontmatter and add the rule's. */
export function toCursorRule(skill: string): string {
  const body = skill.replace(/^---\n[\s\S]*?\n---\n/, "").replace(/^\n+/, "");
  return `---\ndescription: Check Divina promises when editing code or billing/pricing/retention/SLA/terms\nalwaysApply: true\n---\n${body}`;
}

type Outcome = "created" | "updated" | "unchanged" | "skipped";

async function isSymlink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Never writes through a symlink (it could point outside the project) and never clobbers a differing file without force. */
async function installFile(path: string, content: string, opts: { force: boolean; dryRun: boolean }): Promise<Outcome> {
  if (await isSymlink(path)) throw new Error(`${path} is a symbolic link; refusing to write through it`);
  const existing = existsSync(path) ? (await readFile(path, "utf8")).replace(/\r\n/g, "\n") : undefined;
  if (existing === content) return "unchanged";
  if (existing !== undefined && !opts.force) return "skipped";
  if (!opts.dryRun) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return existing === undefined ? "created" : "updated";
}

async function addInstruction(path: string, line: string, opts: { dryRun: boolean }): Promise<"appended" | "created" | "present"> {
  if (await isSymlink(path)) throw new Error(`${path} is a symbolic link; refusing to write through it`);
  if (!existsSync(path)) {
    if (!opts.dryRun) await writeFile(path, `${line}\n`);
    return "created";
  }
  const text = await readFile(path, "utf8");
  if (text.includes(INSTRUCTION_MARKER)) return "present";
  if (!opts.dryRun) await writeFile(path, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`);
  return "appended";
}

async function install(args: string[], io: IO): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      agent: { type: "string" },
      user: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "no-instruction": { type: "boolean", default: false },
    },
  });
  if (!values.agent) {
    io.err(`divina: --agent is required (claude, codex, cursor or all)\n\n${SKILL_USAGE}`);
    return 2;
  }
  const requested = values.agent === "all" ? [...AGENTS] : values.agent.split(",").map((a) => a.trim());
  const bad = requested.filter((a) => !(AGENTS as readonly string[]).includes(a));
  if (bad.length > 0) {
    io.err(`divina: unknown agent "${bad.join('", "')}" (use claude, codex, cursor or all)\n`);
    return 2;
  }
  const agents = [...new Set(requested)] as Agent[];
  if (values.user) {
    const unsupported = agents.filter((a) => !TARGETS[a].userFile);
    if (unsupported.length > 0) {
      io.err(`divina: --user is only supported for claude; ${unsupported.join(", ")} install per project (drop --user)\n`);
      return 2;
    }
  }

  const cwd = io.cwd ?? process.cwd();
  const home = io.home ?? homedir();
  const opts = { force: values.force, dryRun: values["dry-run"] };
  const skill = await readSkill();
  const prefix = opts.dryRun ? "would " : "";
  let skipped = 0;

  for (const agent of agents) {
    const target = TARGETS[agent];
    const path = values.user ? join(home, target.userFile!) : join(cwd, target.file);
    const shown = values.user ? `~/${target.userFile}` : target.file;
    const content = agent === "cursor" ? toCursorRule(skill) : skill;
    const outcome = await installFile(path, content, opts);
    if (outcome === "skipped") {
      skipped++;
      io.out(`skipped   ${shown}: exists and differs from the bundled skill (use --force to replace it)\n`);
    } else {
      io.out(`${outcome === "unchanged" ? "up to date" : `${prefix}${outcome}`.padEnd(9)} ${shown}\n`);
    }
    if (!values.user && !values["no-instruction"]) {
      const result = await addInstruction(join(cwd, target.instructionFile), target.instruction, opts);
      if (result !== "present") io.out(`${`${prefix}${result}`.padEnd(9)} ${target.instructionFile}: instruction line\n`);
    }
  }
  if (values.user) io.out("Add the instruction line to your own CLAUDE.md if you want it everywhere.\n");
  return skipped > 0 ? 1 : 0;
}

export async function runSkill(args: string[], io: IO): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "install":
      return await install(rest, io);
    case "print":
      io.out(await readSkill());
      return 0;
    case "path":
      io.out(`${bundledSkillPath()}\n`);
      return 0;
    case undefined:
      io.out(SKILL_USAGE);
      return 0;
    default:
      io.err(`divina: unknown skill command "${sub}"\n\n${SKILL_USAGE}`);
      return 2;
  }
}
