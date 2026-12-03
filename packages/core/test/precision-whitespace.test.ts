import { describe, expect, it } from "vitest";
import { detect, parseUnifiedDiff, type PromiseRecord } from "../src/index.js";
import { normalizeWhitespace } from "../src/lines.js";

const promise = (anchors: PromiseRecord["anchors"]): PromiseRecord => ({
  id: "p", promise: "p", source: "test", severity: "review", anchors,
});

/** Build a one-hunk patch from raw hunk body lines (each already prefixed with ' ', '-' or '+'). */
function patch(path: string, body: string[]): string {
  const rem = body.filter((l) => l[0] !== "+").length;
  const add = body.filter((l) => l[0] !== "-").length;
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${rem} +1,${add} @@\n${body.join("\n")}\n`;
}
const hits = (anchors: PromiseRecord["anchors"], path: string, body: string[]) =>
  detect([promise(anchors)], parseUnifiedDiff(patch(path, body))).length;

describe("whitespace-only churn is ignored", () => {
  const anchors = { keys: ["refund_window_days"], literals: ["30"] };
  it("inner spacing change in YAML does not match", () => {
    expect(hits(anchors, "p.yml", ["-refund_window_days: 30", "+refund_window_days:    30"])).toBe(0);
  });
  it("trailing whitespace and CRLF churn do not match", () => {
    expect(hits(anchors, "p.ts", ["-const refund_window_days = 30;", "+const refund_window_days = 30;   "])).toBe(0);
    expect(hits(anchors, "p.ts", ["-  refund_window_days = 30", "+refund_window_days = 30"])).toBe(0);
  });
  it("re-indent of a non-indentation-sensitive file does not match", () => {
    expect(hits(anchors, "p.json", ['-{"refund_window_days": 30}', '+  {"refund_window_days":   30}'])).toBe(0);
  });
  it("a changed value still matches (both sides)", () => {
    const m = detect([promise(anchors)], parseUnifiedDiff(patch("p.yml", ["-refund_window_days: 30", "+refund_window_days:    14"])));
    expect(m).toHaveLength(1);
    expect(m[0]!.reasons.some((r) => r.line === "refund_window_days:    14")).toBe(true);
  });
  it("only the whitespace-only pair is dropped; a real change in the same hunk matches", () => {
    const body = ["-refund_window_days: 30", "-other: 1", "+refund_window_days:   30", "+other: 2"];
    expect(hits({ keys: ["refund_window_days"] }, "p.yml", body)).toBe(0);
    expect(hits({ keys: ["other"] }, "p.yml", body)).toBe(1);
  });
  it("hand-built diffs without hunk info are never paired (conservative)", () => {
    const d = { files: [{ path: "p.yml", added: ["k:   1"], removed: ["k: 1"] }] };
    expect(detect([promise({ keys: ["k"] })], d)).toHaveLength(1);
  });
});

describe("whitespace changes that can alter meaning still match", () => {
  it("whitespace inside a string literal that changes its value", () => {
    expect(hits({ keys: ["label"] }, "a.ts", ['-const label = "a b";', '+const label = "a  b";'])).toBe(1);
    expect(hits({ keys: ["label"] }, "a.ts", ["-const label = 'a b';", "+const label = 'a\tb';"])).toBe(1);
    expect(hits({ keys: ["label"] }, "a.ts", ["-const label = `a b`;", "+const label = `a  b`;"])).toBe(1);
  });
  it("whitespace outside the string on the same line is still ignored", () => {
    expect(hits({ keys: ["label"] }, "a.ts", ['-const label = "a b";', '+const   label  =  "a b";'])).toBe(0);
  });
  it("an unterminated quote keeps the rest of the line verbatim (prefers a false alarm)", () => {
    expect(hits({ keys: ["note"] }, "a.ts", ["-note = it's  fine", "+note = it's fine"])).toBe(1);
  });
  it("YAML indentation change matches (nesting is semantic)", () => {
    expect(hits({ keys: ["window"] }, "p.yml", ["-  window: 30", "+    window: 30"])).toBe(1);
    expect(hits({ keys: ["window"] }, "p.yaml", ["-window: 30", "+  window: 30"])).toBe(1);
  });
  it("Makefile tab vs spaces matches", () => {
    expect(hits({ keys: ["WINDOW"] }, "Makefile", ["-\t@echo $(WINDOW)", "+    @echo $(WINDOW)"])).toBe(1);
    expect(hits({ keys: ["WINDOW"] }, "build/rules.mk", ["-\t@echo $(WINDOW)", "+ @echo $(WINDOW)"])).toBe(1);
  });
  it("Python indentation change matches", () => {
    expect(hits({ symbols: ["window"] }, "a.py", ["-    window = 30", "+        window = 30"])).toBe(1);
  });
  it("whitespace inside a token is not collapsed away (a b -> ab)", () => {
    expect(hits({ keys: ["a"] }, "a.ts", ["-a b", "+ab"])).toBe(1);
  });
});

describe("pairing is positional, not global", () => {
  it("swapped lines in one block are not cancelled", () => {
    expect(hits({ keys: ["a"] }, "a.py", ["-a = 1", "-b = 2", "+b = 2", "+a = 1"])).toBe(1);
    expect(hits({ keys: ["b"] }, "a.py", ["-a = 1", "-b = 2", "+b = 2", "+a = 1"])).toBe(1);
  });
  it("identical line removed in one block and added in another (moved over context) still matches", () => {
    const body = ["-timeout = 30", " keep", "+timeout = 30"];
    expect(hits({ keys: ["timeout"] }, "a.ts", body)).toBe(1);
  });
  it("pure deletion and pure addition still match", () => {
    expect(hits({ keys: ["k"] }, "a.yml", ["-k: 1"])).toBe(1);
    expect(hits({ keys: ["k"] }, "a.yml", ["+k: 1"])).toBe(1);
  });
});

describe("normalizeWhitespace", () => {
  it("collapses and trims outside quotes", () => {
    expect(normalizeWhitespace("  a \t  b  ", "x.ts")).toBe("a b");
  });
  it("keeps leading whitespace verbatim for indentation-sensitive files", () => {
    expect(normalizeWhitespace("  a   b ", "x.yml")).toBe("  a b");
    expect(normalizeWhitespace("\ta", "dir/Makefile")).toBe("\ta");
  });
  it("keeps escaped quotes inside strings correct", () => {
    expect(normalizeWhitespace('x = "a \\"  b"  ;', "x.ts")).toBe('x = "a \\"  b" ;');
  });
});
