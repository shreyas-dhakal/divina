import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run, type IO } from "../src/commands.js";

const PROMISES = [
  {
    id: "refund-window-annual",
    promise: "Annual plans can be refunded within 30 days",
    source: "Terms 4.2",
    severity: "block",
    enforce: true,
    owner: "legal",
    anchors: { files: ["src/billing/**"], literals: ["30"] },
  },
  {
    id: "retention",
    promise: "Logs kept 90 days",
    source: "DPA",
    severity: "review",
    anchors: { keys: ["log_retention_days"] },
  },
];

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

async function seed(data: unknown = PROMISES) {
  await run(["init"], io());
  await writeFile(".divina/promises.json", JSON.stringify(data));
  out = err = "";
}

describe("init", () => {
  it("creates the file and never overwrites it", async () => {
    expect(await run(["init"], io())).toBe(0);
    expect(await readFile(".divina/promises.json", "utf8")).toBe("[]\n");
    await writeFile(".divina/promises.json", '[{"keep":true}]');
    out = "";
    expect(await run(["init"], io())).toBe(0);
    expect(out).toContain("already exists");
    expect(await readFile(".divina/promises.json", "utf8")).toBe('[{"keep":true}]');
  });
});

describe("validate", () => {
  it("passes valid files", async () => {
    await seed();
    expect(await run(["validate"], io())).toBe(0);
    expect(out).toContain("2 promises, valid");
  });
  it("reports every bad record and duplicate ids", async () => {
    await seed([{ id: "a" }, { ...PROMISES[1] }, { ...PROMISES[1] }]);
    expect(await run(["validate"], io())).toBe(1);
    expect(err).toContain('[0] (id "a")');
    expect(err).toContain('duplicate promise id "retention"');
    expect(err).toContain("2 errors");
  });
  it("fails on missing or non-array files", async () => {
    expect(await run(["validate", "--file", "nope.json"], io())).toBe(1);
    await seed({ not: "array" });
    expect(await run(["validate"], io())).toBe(1);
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
    await seed([{ ...PROMISES[0], enforce: false }]);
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
    await run(["init"], io());
    expect(await run(["check", "--diff", "-", "--file", "missing.json"], io())).toBe(2);
    expect(err).toContain("divina:");
    expect(await run(["bogus"], io())).toBe(2);
  });
});
