import { describe, expect, it } from "vitest";
import { detect, parseUnifiedDiff, type PromiseRecord } from "../src/index.js";

const promise = (anchors: PromiseRecord["anchors"]): PromiseRecord => ({
  id: "p", promise: "p", source: "test", severity: "review", anchors,
});

function patch(path: string, body: string[]): string {
  const rem = body.filter((l) => l[0] !== "+").length;
  const add = body.filter((l) => l[0] !== "-").length;
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${rem} +1,${add} @@\n${body.join("\n")}\n`;
}
const all = { symbols: ["refundDays"], keys: ["refund_days"], literals: ["30"] };
/** Number of reasons produced when one added line is changed. */
function reasonsFor(path: string, added: string, anchors: PromiseRecord["anchors"] = all): number {
  const m = detect([promise(anchors)], parseUnifiedDiff(patch(path, [`+${added}`])));
  return m[0]?.reasons.length ?? 0;
}

describe("whole-line comments are ignored by symbols, keys and literals", () => {
  const cases: [string, string][] = [
    ["a.ts", "// refund_days: 30 refundDays"],
    ["a.ts", "   //refund_days = 30"],
    ["a.go", "// refundDays is 30"],
    ["a.rs", "/// refund_days = 30"],
    ["a.py", "# refund_days = 30"],
    ["conf.yml", "  # refund_days: 30"],
    ["Makefile", "# refund_days = 30"],
    ["a.sql", "-- refund_days = 30"],
    ["a.lua", "-- refundDays 30"],
    ["a.ini", "; refund_days=30"],
    ["a.html", "<!-- refund_days 30 -->"],
    ["a.md", "<!-- refund_days 30 -->"],
    ["a.java", "/* refund_days 30 */"],
    ["a.java", "/** refundDays 30 */"],
    ["a.java", "   * @param refundDays 30"],
    ["a.java", "*/"],
    ["a.css", "/* refund_days 30 */"],
    ["a.php", "# refund_days 30"],
    [".env", "# refund_days=30"],
  ];
  for (const [path, line] of cases) {
    it(`${path}: ${line}`, () => expect(reasonsFor(path, line)).toBe(0));
  }

  it("follows a multi-line block comment within one change block", () => {
    const body = ["+/*", "+ refund_days is 30", "+ for refundDays", "+ */"];
    expect(detect([promise(all)], parseUnifiedDiff(patch("a.ts", body)))).toEqual([]);
  });
  it("a block opener does not swallow unrelated added lines in a later block", () => {
    const body = ["+/* open", " ctx", "+const refund_days = 14;"];
    expect(detect([promise(all)], parseUnifiedDiff(patch("a.ts", body)))).toHaveLength(1);
  });
});

describe("anything with code on the line still matches", () => {
  const cases: [string, string][] = [
    ["a.ts", 'const doc = "// refund_days 30";'],
    ["a.ts", "const refund_days = 30; // set"],
    ["a.ts", 'const url = "http://x/refund_days";'],
    ["a.ts", "refund_days = 30 /* comment */"],
    ["a.ts", "/* x */ const refund_days = 30;"],
    ["a.ts", '"// refund_days 30",'],
    ["a.ts", "`# refund_days 30`"],
    ["a.py", 'x = "# refund_days"'],
    ["a.py", "refund_days = 30  # days"],
    ["a.c", "#define refund_days 30"],
    ["a.c", "#include <refund_days.h>"],
    ["a.c", "*refund_days = 30;"],
    ["a.ts", "  * refund_days"], // could be a continued multiplication, so not assumed to be a comment
    ["a.ts", "*/ refund_days();"],
    ["a.sql", "SELECT 30 AS refund_days -- c"],
    ["a.md", "# refund_days heading"], // markdown "#" is a heading, not a comment
    ["notes.txt", "// refund_days 30"], // unknown file type: nothing is assumed to be a comment
    ["a.json", "// refund_days 30"],
  ];
  for (const [path, line] of cases) {
    it(`${path}: ${line}`, () => expect(reasonsFor(path, line)).toBeGreaterThan(0));
  }
});

describe("executable and tool directives are code", () => {
  const cases: [string, string][] = [
    ["a.sh", "#!/usr/bin/env refund_days"],
    ["a.ts", "// eslint-disable-next-line refund_days"],
    ["a.ts", "// @ts-expect-error refund_days"],
    ["a.go", "//go:build refund_days"],
    ["a.py", "# noqa refund_days"],
    ["a.py", "# type: ignore refund_days"],
    ["a.js", "//# sourceMappingURL=refund_days.map"],
  ];
  for (const [path, line] of cases) {
    it(`${path}: ${line}`, () => expect(reasonsFor(path, line)).toBeGreaterThan(0));
  }
});

describe("comments: include opts back in", () => {
  it("matches comment-only lines when the anchor opts in", () => {
    expect(reasonsFor("a.ts", "// refund_days: 30", { ...all, comments: "include" })).toBeGreaterThan(0);
    expect(reasonsFor("a.yml", "# refund_days: 30", { keys: ["refund_days"], comments: "include" })).toBe(1);
  });
  it("still ignores whitespace-only churn when opted in", () => {
    const body = ["-// refund_days: 30", "+//   refund_days: 30"];
    expect(detect([promise({ ...all, comments: "include" })], parseUnifiedDiff(patch("a.ts", body)))).toEqual([]);
  });
});

describe("files anchors are unaffected", () => {
  it("a comment-only change in a watched file still matches", () => {
    const m = detect([promise({ files: ["src/**"] })], parseUnifiedDiff(patch("src/a.ts", ["-// old", "+// new"])));
    expect(m).toHaveLength(1);
    expect(m[0]!.reasons[0]).toMatchObject({ kind: "file" });
  });
});

describe("code changed alongside a comment", () => {
  it("matches on the code line and not the comment line", () => {
    const body = ["-// refund_days: 30", "-const refund_days = 30;", "+// refund_days: 14", "+const refund_days = 14;"];
    const m = detect([promise({ keys: ["refund_days"] })], parseUnifiedDiff(patch("a.ts", body)));
    expect(m[0]!.reasons.map((r) => r.line)).toEqual(["const refund_days = 14;", "const refund_days = 30;"]);
  });
  it("commenting code out counts: the removed code line matches", () => {
    const body = ["-const refund_days = 30;", "+// const refund_days = 30;"];
    expect(detect([promise({ keys: ["refund_days"] })], parseUnifiedDiff(patch("a.ts", body)))).toHaveLength(1);
  });
});
