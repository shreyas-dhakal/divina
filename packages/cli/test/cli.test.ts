import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run, type IO } from "../src/commands.js";

const MD = `# Promises

## refund-window-annual
- promise: Annual plans can be refunded within 30 days
- source: Terms 4.2
- severity: block
- enforce: true
- owner: legal
- anchors:
  - files: src/billing/**
  - literals: 30 near refund

## retention
- promise: Logs kept 90 days
- source: DPA
- severity: review
- anchors:
  - keys: log_retention_days
`;

const DIFF_REFUND = `diff --git a/src/billing/refunds.ts b/src/billing/refunds.ts
--- a/src/billing/refunds.ts
+++ b/src/billing/refunds.ts
@@ -1,2 +1,2 @@
-const REFUND_DAYS = 30;
+const REFUND_DAYS = 14;
`;
const DIFF_UNRELATED = `diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1 +1 @@
-hello
+hello world
`;

let dir: string;
let prev: string;
let out: string;
let err: string;
let stdin: string;
let gitArgs: string[][];
const io = (): IO => ({
  out: (s) => void (out += s),
  err: (s) => void (err += s),
  stdin: async () => stdin,
  git: (a) => {
    gitArgs.push(a);
    return DIFF_REFUND;
  },
});

beforeEach(async () => {
  prev = process.cwd();
  dir = await mkdtemp(join(tmpdir(), "divina-cli-"));
  process.chdir(dir);
  out = err = stdin = "";
  gitArgs = [];
});
afterEach(() => process.chdir(prev));

async function seed(markdown: string = MD) {
  await writeFile("PROMISES.md", markdown);
  out = err = "";
}

describe("init", () => {
  it("creates PROMISES.md, which validates as empty, and never overwrites it", async () => {
    expect(await run(["init"], io())).toBe(0);
    expect(await readFile("PROMISES.md", "utf8")).toContain("# Promises");
    out = "";
    expect(await run(["validate"], io())).toBe(0);
    expect(out).toContain("0 promises, valid");
    await writeFile("PROMISES.md", "keep me");
    out = "";
    expect(await run(["init"], io())).toBe(0);
    expect(out).toContain("already exists");
    expect(await readFile("PROMISES.md", "utf8")).toBe("keep me");
  });
});

describe("validate", () => {
  it("passes valid files", async () => {
    await seed();
    expect(await run(["validate"], io())).toBe(0);
    expect(out).toContain("2 promises, valid");
  });
  it("reports every problem with file:line", async () => {
    await seed("## a\n- promise: x\n- severty: block\n\n## Bad Id\n\n## c\n- promise: x\n- source: y\n- severity: info\n- anchors:\n  - literals: 30 near\n");
    expect(await run(["validate"], io())).toBe(1);
    expect(err).toContain('PROMISES.md:3: unknown field "severty"');
    expect(err).toContain('PROMISES.md:5: invalid promise id "Bad Id"');
    expect(err).toContain("PROMISES.md:7:");
    expect(err).toContain("5 errors");
  });
  it("fails on a missing file", async () => {
    expect(await run(["validate", "--file", "nope.md"], io())).toBe(2);
  });
  it("still validates legacy JSON files via --file", async () => {
    await writeFile("p.json", JSON.stringify([{ id: "a", promise: "x", source: "y", severity: "info" }, { id: "a", promise: "x", source: "y", severity: "info" }]));
    expect(await run(["validate", "--file", "p.json"], io())).toBe(1);
    expect(err).toContain('duplicate promise id "a"');
  });
});

describe("list", () => {
  it("lists promises", async () => {
    await seed();
    expect(await run(["list"], io())).toBe(0);
    expect(out).toContain("refund-window-annual [enforced]");
    expect(out).toContain("retention");
  });
});

describe("check", () => {
  it("flags touched promises from stdin and exits 0 by default", async () => {
    await seed();
    stdin = DIFF_REFUND;
    expect(await run(["check", "--diff", "-"], io())).toBe(0);
    expect(out).toContain("refund-window-annual [enforced]");
    expect(out).toContain("source: Terms 4.2");
    expect(out).toContain("owner: legal");
    expect(out).not.toContain("retention");
  });
  it("exits 1 only with --fail-on-enforced and an enforced block promise", async () => {
    await seed();
    stdin = DIFF_REFUND;
    expect(await run(["check", "--diff", "-", "--fail-on-enforced"], io())).toBe(1);
    stdin = DIFF_UNRELATED;
    expect(await run(["check", "--diff", "-", "--fail-on-enforced"], io())).toBe(0);
    expect(out).toContain("No promises touched");
  });
  it("does not fail on a block promise that is not enforced", async () => {
    await seed(MD.replace("- enforce: true\n", ""));
    stdin = DIFF_REFUND;
    expect(await run(["check", "--diff", "-", "--fail-on-enforced"], io())).toBe(0);
  });
  it("emits JSON", async () => {
    await seed();
    stdin = DIFF_REFUND;
    await run(["check", "--diff", "-", "--format", "json"], io());
    const j = JSON.parse(out);
    expect(j.enforcedCount).toBe(1);
    expect(j.touched[0]).toMatchObject({ id: "refund-window-annual", owner: "legal", enforce: true });
    expect(j.touched[0].reasons.length).toBeGreaterThan(0);
  });
  it("reads a diff file and uses git for --base and the default", async () => {
    await seed();
    await writeFile("p.diff", DIFF_REFUND);
    await run(["check", "--diff", "p.diff"], io());
    expect(out).toContain("refund-window-annual");
    await run(["check", "--base", "origin/main"], io());
    await run(["check"], io());
    expect(gitArgs).toEqual([["diff", "origin/main...HEAD"], ["diff", "HEAD"]]);
  });
  it("returns 2 for bad format, missing promises file and unknown commands", async () => {
    await seed();
    expect(await run(["check", "--diff", "-", "--format", "xml"], io())).toBe(2);
    expect(await run(["check", "--diff", "-", "--file", "missing.md"], io())).toBe(2);
    expect(err).toContain("divina:");
    expect(await run(["bogus"], io())).toBe(2);
  });
});
