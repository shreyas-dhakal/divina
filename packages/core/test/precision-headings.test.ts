import { describe, expect, it } from "vitest";
import { detect, parseUnifiedDiff, type PromiseRecord } from "../src/index.js";

const promise = (anchors: PromiseRecord["anchors"]): PromiseRecord => ({
  id: "p", promise: "p", source: "test", severity: "review", anchors,
});

const HEADED = [
  "diff --git a/src/policy.ts b/src/policy.ts",
  "--- a/src/policy.ts",
  "+++ b/src/policy.ts",
  "@@ -9,7 +9,7 @@ export function applyRefundWindow({ purchase }: {",
  "   const a = 1;",
  "   const b = 2;",
  "   const c = 3;",
  "-  return purchase.isSettled;",
  "+  return purchase.hasReceipt;",
  " }",
  " ",
  " export const x = 1;",
  "",
].join("\n");

describe("parseUnifiedDiff keeps hunk headings", () => {
  it("records the heading text after the closing @@", () => {
    const [file] = parseUnifiedDiff(HEADED).files;
    expect(file!.hunkHeadings).toEqual(["export function applyRefundWindow({ purchase }: {"]);
    expect(file!.hunks![0]!.heading).toBe("export function applyRefundWindow({ purchase }: {");
    expect(file).toMatchObject({ added: ["  return purchase.hasReceipt;"], removed: ["  return purchase.isSettled;"] });
  });
  it("omits the field when no hunk has a heading", () => {
    const [file] = parseUnifiedDiff("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n").files;
    expect(file!.hunkHeadings).toBeUndefined();
    expect(file!.hunks![0]!.heading).toBeUndefined();
  });
  it("collects one heading per hunk in order", () => {
    const patch = "--- a/x\n+++ b/x\n@@ -1 +1 @@ first\n-a\n+b\n@@ -9 +9 @@ second\n-c\n+d\n";
    expect(parseUnifiedDiff(patch).files[0]!.hunkHeadings).toEqual(["first", "second"]);
  });
});

describe("headings: include", () => {
  const diff = () => parseUnifiedDiff(HEADED);
  it("is off by default: the unchanged enclosing symbol does not match", () => {
    expect(detect([promise({ symbols: ["applyRefundWindow"] })], diff())).toEqual([]);
  });
  it("matches the hunk heading with via: hunk-heading when opted in", () => {
    const m = detect([promise({ symbols: ["applyRefundWindow"], headings: "include" })], diff());
    expect(m).toHaveLength(1);
    expect(m[0]!.reasons).toEqual([{
      kind: "symbol", anchor: "applyRefundWindow", path: "src/policy.ts",
      line: "export function applyRefundWindow({ purchase }: {", via: "hunk-heading",
    }]);
  });
  it("only symbols use headings, not keys or literals", () => {
    expect(detect([promise({ keys: ["applyRefundWindow"], literals: ["applyRefundWindow"], headings: "include" })], diff())).toEqual([]);
  });
  it("does not add a heading reason when the symbol already matched a changed line", () => {
    const patch = HEADED.replace("return purchase.hasReceipt;", "return applyRefundWindow(purchase);");
    const m = detect([promise({ symbols: ["applyRefundWindow"], headings: "include" })], parseUnifiedDiff(patch));
    expect(m[0]!.reasons.map((r) => r.via)).toEqual([undefined]);
  });
  it("a whitespace-only or comment-only hunk does not trigger the heading", () => {
    const ws = HEADED.replace("-  return purchase.isSettled;\n+  return purchase.hasReceipt;", "-  return a;\n+  return   a;");
    expect(detect([promise({ symbols: ["applyRefundWindow"], headings: "include" })], parseUnifiedDiff(ws))).toEqual([]);
    const cm = HEADED.replace("-  return purchase.isSettled;\n+  return purchase.hasReceipt;", "-  // old\n+  // new");
    expect(detect([promise({ symbols: ["applyRefundWindow"], headings: "include" })], parseUnifiedDiff(cm))).toEqual([]);
  });
  it("the known false-alarm cost: a change after the function still names it", () => {
    const patch = HEADED.replace("-  return purchase.isSettled;\n+  return purchase.hasReceipt;", "-  const label = 'a';\n+  const label = 'b';");
    expect(detect([promise({ symbols: ["applyRefundWindow"], headings: "include" })], parseUnifiedDiff(patch))).toHaveLength(1);
  });
  it("ignored paths are still skipped", () => {
    expect(detect([promise({ symbols: ["applyRefundWindow"], headings: "include", ignore: ["src/**"] })], diff())).toEqual([]);
  });
});
