import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { run, type IO } from "../src/commands.js";

const first = [
  "# Promises",
  "<!-- ## annual-refund",
  "- anchors:",
  "  - files: misleading.ts -->",
  "## `annual-refund` <!-- comment -->",
  "Keep this prose and its trailing spaces.  ",
  "- promise: Annual plans have a 30-day refund window.",
  "- source: Terms",
  "- severity: review",
  "- value: refund_window_days = 30",
].join("\n");
const second = "\n\n## other\n- promise: Other commitment\n- severity: info\n- source: Policy\n" +
  "- anchors:\n  - confirmed: true";
const inserted = "\n- anchors:\n  - files: src/billing/policy.ts\n  - symbols: refundWindowDays\n" +
  "  - literals: 30 near refund|window in src/billing/**";

let root: string;
let path: string;
let out: string;
let err: string;
let io: IO;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "divina-cli-anchors-"));
  path = join(root, "PROMISES.md");
  await mkdir(join(root, "src/billing"), { recursive: true });
  await writeFile(join(root, "src/billing/policy.ts"), "\nexport const refundWindowDays = 30;\n");
  await writeFile(path, first + second);
  out = err = "";
  io = {
    cwd: root, env: {},
    out: (text) => { out += text; },
    err: (text) => { err += text; },
    stdin: async () => "",
    git: () => { throw new Error("git is unnecessary"); },
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("shows the same ranked evidence in text and JSON", async () => {
  expect(await run(["anchors", "suggest", "annual-refund", "--root", root], io)).toBe(0);
  expect(out).toContain("src/billing/policy.ts:2");
  expect(out).toContain("30 near refund|window in src/billing/**");
  out = "";
  expect(await run(["anchors", "suggest", "annual-refund", "--format", "json"], io)).toBe(0);
  expect(JSON.parse(out)).toMatchObject({
    id: "annual-refund", files: ["src/billing/policy.ts"], symbols: ["refundWindowDays"],
    evidence: expect.arrayContaining([expect.objectContaining({ path: "src/billing/policy.ts", line: 2 })]),
  });
  expect(await readFile(path, "utf8")).toBe(first + second);
});

it("inserts a missing block and preserves all other bytes in a CRLF file", async () => {
  const crlf = (text: string) => text.replaceAll("\n", "\r\n");
  await writeFile(path, crlf(first + second));
  expect(await run(["anchors", "apply", "annual-refund", "--yes"], io)).toBe(0);
  expect(out).toContain("+  - files: src/billing/policy.ts");
  expect(await readFile(path, "utf8")).toBe(crlf(first + inserted + second));
});

it("merges into existing lists, keeps comments and order, and resets confirmation only for changed anchors", async () => {
  const before = first + "\n* anchors: <!-- note -->\n\t * files: previous.ts <!-- checked -->\n" +
    "Keep this note.\n\t * confirmed: tr<!-- legacy -->ue\n- owner: legal" + second;
  await writeFile(path, before);
  expect(await run(["anchors", "apply", "annual-refund", "--yes"], io)).toBe(0);
  const after = before
    .replace("previous.ts", "previous.ts, src/billing/policy.ts")
    .replace("tr<!-- legacy -->ue", "false<!-- legacy -->")
    .replace("* anchors: <!-- note -->", "* anchors: <!-- note -->\n  - symbols: refundWindowDays\n" +
      "  - literals: 30 near refund|window in src/billing/**");
  expect(await readFile(path, "utf8")).toBe(after);
  await writeFile(path, after.replace("false<!-- legacy -->", "true<!-- legacy -->"));
  expect(await run(["anchors", "apply", "annual-refund", "--yes"], io)).toBe(0);
  expect(await readFile(path, "utf8")).toBe(after.replace("false<!-- legacy -->", "true<!-- legacy -->"));
});

it("previews the diff and requires approval before writing", async () => {
  expect(await run(["anchors", "apply", "annual-refund"], io)).toBe(2);
  expect(err).toContain("--yes");
  expect(out).toContain("+  - symbols: refundWindowDays");
  io.confirm = async () => false;
  expect(await run(["anchors", "apply", "annual-refund"], io)).toBe(0);
  expect(await readFile(path, "utf8")).toBe(first + second);
  io.confirm = async () => true;
  expect(await run(["anchors", "apply", "annual-refund"], io)).toBe(0);
  expect(await readFile(path, "utf8")).toBe(first + inserted + second);
});

it("leaves PROMISES.md untouched when evidence cannot be represented in the grammar", async () => {
  const before = first + "\n- anchors:\n  - files: trailing`.ts" + second;
  await writeFile(path, before);
  expect(await run(["anchors", "apply", "annual-refund", "--yes"], io)).toBe(2);
  expect(err).toContain("without changing parsed values");
  expect(await readFile(path, "utf8")).toBe(before);
});

it("preserves commas and trailing spaces in suggested file paths", async () => {
  await writeFile(join(root, "src/billing/refund,old.ts "), "export const refundWindowDays = 30;");
  expect(await run(["anchors", "apply", "annual-refund", "--yes"], io)).toBe(0);
  expect(await readFile(path, "utf8")).toContain("  - files: src/billing/policy.ts, `src/billing/refund,old.ts `");
});

it("leaves a newer edit in place if the file changed during review", async () => {
  const updated = first + second + "\n\nNew note.";
  io.confirm = async () => {
    await writeFile(path, updated);
    return true;
  };
  expect(await run(["anchors", "apply", "annual-refund"], io)).toBe(2);
  expect(err).toContain("changed");
  expect(await readFile(path, "utf8")).toBe(updated);
});
