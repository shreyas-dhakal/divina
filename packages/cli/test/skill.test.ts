import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { run, type IO } from "../src/commands.js";
import { bundledSkillPath, toCursorRule } from "../src/skill.js";

let project: string;
let home: string;
let out: string;
let err: string;
const io = (): IO => ({
  out: (s) => void (out += s),
  err: (s) => void (err += s),
  stdin: async () => "",
  git: () => "",
  cwd: project,
  home,
});
const skill = () => readFileSync(bundledSkillPath(), "utf8").replace(/\r\n/g, "\n");
const read = (rel: string, base = project) => readFileSync(join(base, rel), "utf8");
const LINE = "Check Divina promises before and after changes";

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), "divina-skill-project-"));
  home = await mkdtemp(join(tmpdir(), "divina-skill-home-"));
  out = err = "";
});

describe("divina skill install", () => {
  it("needs --agent and rejects unknown agents", async () => {
    expect(await run(["skill", "install"], io())).toBe(2);
    expect(err).toContain("--agent is required");
    err = "";
    expect(await run(["skill", "install", "--agent", "vim"], io())).toBe(2);
    expect(err).toContain('unknown agent "vim"');
    expect(existsSync(join(project, ".claude"))).toBe(false);
  });

  it("installs the bundled skill for Claude Code and adds the instruction line", async () => {
    expect(await run(["skill", "install", "--agent", "claude"], io())).toBe(0);
    expect(read(".claude/skills/divina/SKILL.md")).toBe(skill());
    expect(read("CLAUDE.md")).toBe(`- ${LINE} (see the divina skill).\n`);
    expect(out).toContain("created   .claude/skills/divina/SKILL.md");
  });

  it("is idempotent: a second run changes nothing and does not repeat the instruction", async () => {
    await run(["skill", "install", "--agent", "claude"], io());
    out = "";
    expect(await run(["skill", "install", "--agent", "claude"], io())).toBe(0);
    expect(out).toContain("up to date");
    expect(read("CLAUDE.md").split(LINE).length - 1).toBe(1);
  });

  it("installs for Codex under .agents/skills with an AGENTS.md line", async () => {
    expect(await run(["skill", "install", "--agent", "codex"], io())).toBe(0);
    expect(read(".agents/skills/divina/SKILL.md")).toBe(skill());
    expect(read("AGENTS.md")).toContain(LINE);
  });

  it("turns the skill into a Cursor rule: rule frontmatter, no skill frontmatter, same body", async () => {
    expect(await run(["skill", "install", "--agent", "cursor"], io())).toBe(0);
    const rule = read(".cursor/rules/divina.mdc");
    expect(rule.startsWith("---\ndescription: Check Divina promises when editing code")).toBe(true);
    expect(rule).toContain("alwaysApply: true");
    expect(rule).not.toContain("name: divina");
    expect(rule).toBe(toCursorRule(skill()));
    expect(rule.split("---").length - 1).toBe(2); // one frontmatter block, no stray second one
    expect(rule).toContain("# Divina: check promises before and after you change code");
  });

  it("--agent all installs all three and writes the shared AGENTS.md line once", async () => {
    expect(await run(["skill", "install", "--agent", "all"], io())).toBe(0);
    for (const f of [".claude/skills/divina/SKILL.md", ".agents/skills/divina/SKILL.md", ".cursor/rules/divina.mdc", "CLAUDE.md", "AGENTS.md"]) {
      expect(existsSync(join(project, f)), f).toBe(true);
    }
    expect(read("AGENTS.md").split(LINE).length - 1).toBe(1);
  });

  it("appends to an existing instruction file without touching what is there", async () => {
    await writeFile(join(project, "CLAUDE.md"), "# My project\nKeep it simple.");
    await run(["skill", "install", "--agent", "claude"], io());
    expect(read("CLAUDE.md")).toBe(`# My project\nKeep it simple.\n- ${LINE} (see the divina skill).\n`);
  });

  it("never overwrites a differing skill without --force, and exits 1 so scripts notice", async () => {
    await mkdir(join(project, ".claude/skills/divina"), { recursive: true });
    await writeFile(join(project, ".claude/skills/divina/SKILL.md"), "my own edited skill\n");
    expect(await run(["skill", "install", "--agent", "claude"], io())).toBe(1);
    expect(out).toContain("exists and differs");
    expect(read(".claude/skills/divina/SKILL.md")).toBe("my own edited skill\n");
    out = "";
    expect(await run(["skill", "install", "--agent", "claude", "--force"], io())).toBe(0);
    expect(out).toContain("updated");
    expect(read(".claude/skills/divina/SKILL.md")).toBe(skill());
  });

  it("--dry-run reports what it would do and writes nothing", async () => {
    expect(await run(["skill", "install", "--agent", "all", "--dry-run"], io())).toBe(0);
    expect(out).toContain("would created");
    expect(existsSync(join(project, ".claude"))).toBe(false);
    expect(existsSync(join(project, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(project, "AGENTS.md"))).toBe(false);
  });

  it("--no-instruction leaves CLAUDE.md alone", async () => {
    await run(["skill", "install", "--agent", "claude", "--no-instruction"], io());
    expect(existsSync(join(project, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(project, ".claude/skills/divina/SKILL.md"))).toBe(true);
  });

  it("--user installs for Claude Code into the home directory, not the project; others refuse", async () => {
    expect(await run(["skill", "install", "--agent", "claude", "--user"], io())).toBe(0);
    expect(read(".claude/skills/divina/SKILL.md", home)).toBe(skill());
    expect(existsSync(join(project, ".claude"))).toBe(false);
    expect(existsSync(join(project, "CLAUDE.md"))).toBe(false);
    err = "";
    expect(await run(["skill", "install", "--agent", "codex", "--user"], io())).toBe(2);
    expect(err).toContain("--user is only supported for claude");
  });

  it("refuses to write through a symbolic link", async () => {
    const outside = join(await mkdtemp(join(tmpdir(), "divina-skill-outside-")), "target.md");
    await writeFile(outside, "precious\n");
    await mkdir(join(project, ".claude/skills/divina"), { recursive: true });
    symlinkSync(outside, join(project, ".claude/skills/divina/SKILL.md"));
    expect(await run(["skill", "install", "--agent", "claude", "--force"], io())).toBe(2);
    expect(err).toContain("symbolic link");
    expect(await readFile(outside, "utf8")).toBe("precious\n");
    // and the same for the instruction file
    const other = join(await mkdtemp(join(tmpdir(), "divina-skill-outside-")), "claude.md");
    await writeFile(other, "precious\n");
    symlinkSync(other, join(project, "AGENTS.md"));
    err = "";
    expect(await run(["skill", "install", "--agent", "codex"], io())).toBe(2);
    expect(await readFile(other, "utf8")).toBe("precious\n");
  });
});

describe("divina skill print / path", () => {
  it("print outputs the bundled skill and path points at it", async () => {
    expect(await run(["skill", "print"], io())).toBe(0);
    expect(out).toBe(skill());
    out = "";
    expect(await run(["skill", "path"], io())).toBe(0);
    expect(out.trim()).toBe(bundledSkillPath());
  });

  it("the bundled skill is the real divina skill", () => {
    expect(skill()).toMatch(/^---\nname: divina\n/);
    expect(skill()).toContain("promises_for_files");
  });

  it("prints usage without a subcommand and fails on an unknown one", async () => {
    expect(await run(["skill"], io())).toBe(0);
    expect(out).toContain("divina skill install");
    expect(await run(["skill", "bogus"], io())).toBe(2);
  });
});

describe("npm-only user experience", () => {
  it("--version, -v and version print the package version", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    for (const flag of ["--version", "-v", "version"]) {
      out = "";
      expect(await run([flag], io())).toBe(0);
      expect(out).toBe(`${pkg.version}\n`);
    }
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("init points at things an npm-only user has, not at repository paths", async () => {
    // `divina init` writes PROMISES.md relative to the process working directory, so run it inside the
    // temp project (otherwise it would drop a real file into the package directory).
    const previous = process.cwd();
    process.chdir(project);
    try {
      expect(await run(["init"], io())).toBe(0);
    } finally {
      process.chdir(previous);
    }
    expect(existsSync(join(project, "PROMISES.md"))).toBe(true);
    expect(out).toContain("npx -y @getdivina/mcp");
    expect(out).toContain("divina skill install --agent claude");
    expect(out).not.toContain("packages/mcp/README.md");
    expect(out).not.toContain("skills/divina/SKILL.md");
  });
});
