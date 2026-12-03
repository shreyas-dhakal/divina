import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createLocalStore, detect, parseUnifiedDiff, readPromisesFile, type Diff, type PromiseRecord } from "../src/index.js";

const md = (content: string) => {
  const file = join(mkdtempSync(join(tmpdir(), "divina-md-")), "PROMISES.md");
  writeFileSync(file, content);
  return file;
};
const p = (anchors: PromiseRecord["anchors"]): PromiseRecord => ({ id: "a", promise: "a", source: "t", severity: "review", anchors });
const d = (path: string, added: string[] = [], removed: string[] = []): Diff => ({ files: [{ path, added, removed }] });

const GOOD = `## refund
- promise: Refunds within 30 days
- source: Terms 4.2
- severity: block
- enforce: true
- anchors:
  - literals: 30 near refund in src/billing/**
`;

describe("PROMISES.md through the store", () => {
  it("loads promises from markdown", async () => {
    const list = await createLocalStore(md(GOOD)).list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "refund", severity: "block", enforce: true });
  });
  it("get() finds by id", async () => {
    expect((await createLocalStore(md(GOOD)).get("refund"))?.id).toBe("refund");
    expect(await createLocalStore(md(GOOD)).get("nope")).toBeUndefined();
  });
  it("throws listing every error, with file:line", async () => {
    const file = md("## a\n- promise: x\n- severty: block\n## B\n");
    const err = await createLocalStore(file).list().catch((e: Error) => e.message);
    expect(err).toContain(`${file}:3: unknown field "severty"`);
    expect(err).toContain(`${file}:4: invalid promise id "B"`);
  });
  it("readPromisesFile returns errors without throwing, and valid promises alongside", async () => {
    const r = await readPromisesFile(md(GOOD + "\n## broken\n- promise: x\n"));
    expect(r.promises.map((x) => x.id)).toEqual(["refund"]);
    expect(r.errors.length).toBeGreaterThan(0);
  });
});

describe("literal anchors: near and in", () => {
  it("near requires a keyword on the same line, case-insensitively, as a substring", () => {
    const a = p({ literals: ["30 near refund|window"] });
    expect(detect([a], d("x.ts", ["const REFUND_DAYS = 30;"]))).toHaveLength(1);
    expect(detect([a], d("x.ts", ["timeout = 30"]))).toEqual([]);
    expect(detect([a], d("x.ts", [], ["windowSize: 30"]))).toHaveLength(1);
  });
  it("near still respects whole-word matching of the literal", () => {
    expect(detect([p({ literals: ["30 near refund"] })], d("x.ts", ["refund = 130"]))).toEqual([]);
  });
  it("in restricts to matching files", () => {
    const a = p({ literals: ["30 in src/billing/**"] });
    expect(detect([a], d("src/billing/r.ts", ["x = 30"]))).toHaveLength(1);
    expect(detect([a], d("src/other/r.ts", ["x = 30"]))).toEqual([]);
  });
  it("near and in combine; reason anchor is the raw anchor string", () => {
    const raw = "30 near refund in src/billing/**";
    const m = detect([p({ literals: [raw] })], d("src/billing/r.ts", ["refund = 30"]));
    expect(m[0]!.reasons[0]).toMatchObject({ kind: "literal", anchor: raw, path: "src/billing/r.ts" });
    expect(detect([p({ literals: [raw] })], d("src/billing/r.ts", ["x = 30"]))).toEqual([]);
  });
  it("backticked multi-word literal", () => {
    expect(detect([p({ literals: ["`grace period`"] })], d("x.ts", ["const msg = \"grace period ends\";"]))).toHaveLength(1);
  });
  it("an invalid literal on an unvalidated record falls back to plain text instead of throwing", () => {
    expect(() => detect([p({ literals: ["30 near"] })], d("x.ts", ["a"]))).not.toThrow();
  });
});

describe("ignore", () => {
  it("excludes files from every anchor kind", () => {
    const a = p({ files: ["src/**"], symbols: ["REFUND_DAYS"], literals: ["30"], ignore: ["**/*.test.ts", "fixtures/**"] });
    expect(detect([a], d("src/refund.test.ts", ["REFUND_DAYS = 30"]))).toEqual([]);
    expect(detect([a], d("fixtures/x.ts", ["REFUND_DAYS = 30"]))).toEqual([]);
    expect(detect([a], d("src/refund.ts", ["REFUND_DAYS = 30"]))).toHaveLength(1);
  });
  it("only the ignored file is dropped from a multi-file diff", () => {
    const diff = parseUnifiedDiff(
      "diff --git a/a.test.ts b/a.test.ts\n--- a/a.test.ts\n+++ b/a.test.ts\n@@ -1 +1 @@\n-x\n+30\n" +
        "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-x\n+30\n",
    );
    const m = detect([p({ literals: ["30"], ignore: ["**/*.test.ts"] })], diff);
    expect(m[0]!.reasons.map((r) => r.path)).toEqual(["b.ts"]);
  });
});
