import { describe, expect, it } from "vitest";
import { globProblem, parseLiteralAnchor, parsePromisesMarkdown, splitList, validatePromiseRecord } from "../src/index.js";

/**
 * Adversarial-input timing tests. Each payload is built at size n and 10n.
 * Linear code takes about 10x longer for 10x input; quadratic code takes about
 * 100x. The ratio bound (under 30x) separates the two with a wide margin, and
 * the absolute ceiling (1000 ms for 1 MB, generous because shared CI runners are noisy) catches a slow-but-linear regression.
 * Timings are best-of-3 and have a small floor so a 1 ms measurement cannot
 * turn scheduler noise into a failure.
 */
const MB = 1024 * 1024;
const CEILING_MS = 1000;
// Timing on shared CI runners is noisy (GC, neighbours). A genuine quadratic regression fails every
// attempt; scheduler noise almost never repeats, so retry instead of loosening the bounds further.
const RETRIES = 3;
// Timings below this are dominated by JIT warm-up, GC and scheduler noise on shared runners, so the
// small-input time is floored here before computing the ratio. A quadratic that matters (seconds at
// 1 MB) has a real small-input time far above this floor and still trips the 30x ratio bound.
const TIME_FLOOR_MS = 8;

function time(fn: () => unknown): number {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    fn();
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

function expectLinear(name: string, make: (n: number) => string, run: (input: string) => unknown, small = 100_000): void {
  it(`${name}: 10x input stays near-linear and 1 MB is under ${CEILING_MS} ms`, { retry: RETRIES }, () => {
    const a = make(small);
    const b = make(small * 10);
    run(a); // warm up
    const ta = Math.max(time(() => run(a)), TIME_FLOOR_MS);
    const tb = time(() => run(b));
    expect(tb / ta, `${name}: ${ta.toFixed(1)} ms -> ${tb.toFixed(1)} ms`).toBeLessThan(30);
    const big = make(MB);
    expect(time(() => run(big)), `${name} at 1 MB`).toBeLessThan(CEILING_MS);
  });
}

const parse = (t: string) => parsePromisesMarkdown(t);
const spaces = (n: number) => " ".repeat(n);
const VALID = "- promise: x\n- source: y\n- severity: info\n";

describe("perf: parsePromisesMarkdown", () => {
  // The F-01 payloads.
  expectLinear("heading with a whitespace run then text (F-01)", (n) => "## a" + spaces(n) + "x\n", parse);
  expectLinear("heading, whitespace run and a carriage return", (n) => "## a" + spaces(n) + "\rx\n", parse);
  expectLinear("heading that is only whitespace", (n) => "##" + spaces(n) + "\n", parse);
  expectLinear("promise value with a whitespace run (F-01)", (n) => "## a\n- promise: x" + spaces(n) + "x\n- source: y\n- severity: info\n", parse);
  expectLinear("bullet with a whitespace run before the colon", (n) => "## a\n- promise" + spaces(n) + "x\n", parse);
  expectLinear("bullet indentation run", (n) => "## a\n" + spaces(n) + "x- promise: y\n", parse);
  expectLinear("bullet marker then whitespace run", (n) => "## a\n-" + spaces(n) + "x\n", parse);
  expectLinear("tab and nbsp runs", (n) => "## a\n- promise:\t " + "\t ".repeat(n / 2) + "x\n", parse);
  expectLinear("repeated unclosed comment openers", (n) => "<!--".repeat(n / 4), parse);
  expectLinear("repeated unclosed comment openers with newlines", (n) => "<!--\n".repeat(n / 5), parse);
  expectLinear("one huge comment", (n) => "<!--" + "x\n".repeat(n / 2) + "-->", parse);
  expectLinear("many tiny comments", (n) => "<!---->".repeat(n / 7) + "\n", parse);
  expectLinear("1 MB unknown field name (edit-distance table)", (n) => "## a\n- " + "k".repeat(n) + ": v\n", parse);
  expectLinear("1 MB near-miss field name", (n) => "## a\n- " + "promis".repeat(n / 6) + ": v\n", parse);
  expectLinear("1 MB value with many commas and backticks", (n) => "## a\n- value: " + "`a,b`,".repeat(n / 6) + "\n", parse);
  expectLinear("1 MB list of anchor entries", (n) => "## a\n" + VALID + "- anchors:\n  - symbols: " + "s,".repeat(n / 2) + "\n", parse);
  expectLinear("many sections", (n) => "## a\n- promise: x\n".repeat(n / 18), parse);
  expectLinear("many duplicate-id headings", (n) => "## a\n".repeat(n / 5), parse);
  expectLinear("many invalid fields", (n) => "## a\n" + "- nope: 1\n".repeat(n / 10), parse);
  expectLinear("many valid promises", (n) => Array.from({ length: n / 60 }, (_, i) => `## p${i}\n${VALID}`).join("\n"), parse);
  expectLinear("1 MB heading id", (n) => "## " + "a".repeat(n) + "\n", parse);
  expectLinear("1 MB id of backticks", (n) => "## " + "`".repeat(n) + "\n", parse);
  expectLinear("CRLF lines", (n) => "## a\r\n- nope: 1\r\n".repeat(n / 17), parse);
});

describe("perf: literal anchors, lists and validation", () => {
  expectLinear("literal with a whitespace run", (n) => "30" + spaces(n) + "near a|b", parseLiteralAnchor);
  expectLinear("literal with 1 MB of backticks", (n) => "`a`".repeat(n / 3).slice(0, n - (n % 2)), (s) => { try { parseLiteralAnchor(s); } catch { /* syntax error is fine */ } });
  expectLinear("literal near list of 1 MB", (n) => "30 near " + "a|".repeat(n / 2), parseLiteralAnchor);
  expectLinear("splitList on 1 MB of commas", (n) => ",".repeat(n), splitList);
  expectLinear("splitList on 1 MB of alternating backticks", (n) => "`,".repeat(n / 2), splitList);
  expectLinear("validatePromiseRecord with 1 MB of literals", (n) => "x".repeat(n), (s) =>
    validatePromiseRecord({ id: "a", promise: "p", source: "s", severity: "info", anchors: { literals: [s], symbols: [s] } }));
});

describe("glob limits", () => {
  it("rejects globs that make picomatch polynomial or huge, with a clear message", () => {
    expect(globProblem("*a*a*a*a*b")).toMatch(/too many \* wildcards/);
    expect(globProblem("x/".repeat(300))).toMatch(/too long/);
    expect(globProblem("{a,b}".repeat(9))).toMatch(/too many/);
    expect(globProblem("a/**/*.test.*")).toBeUndefined();
    expect(globProblem("**/**/**/x")).toMatch(/too many \*\* segments/);
    expect(globProblem("**/a/**/x")).toBeUndefined();
    expect(globProblem("+(a*)+(a*)b")).toMatch(/inside a \( \) group/);
    expect(globProblem("+(a|(b|c))")).toMatch(/nested/);
    expect(globProblem("src/app/(auth)/**/page.tsx")).toBeUndefined();
    expect(globProblem("src/{a,b}/**/*foo*bar*")).toBeUndefined();
  });

  it("surfaces the limit as a validation error on every glob-bearing anchor", () => {
    const rec = (anchors: Record<string, unknown>) => () => validatePromiseRecord({ id: "a", promise: "p", source: "s", severity: "info", anchors });
    expect(rec({ files: ["*a*a*a*a*b"] })).toThrow(/anchors\.files.*too many \* wildcards/);
    expect(rec({ ignore: ["a".repeat(600)] })).toThrow(/anchors\.ignore.*too long/);
    expect(rec({ literals: ["30 in *a*a*a*a*b"] })).toThrow(/anchors\.literals.*"in".*too many \* wildcards/);
  });

  it("reports it through parsePromisesMarkdown with a line number", () => {
    const r = parsePromisesMarkdown("## a\n" + VALID + "- anchors:\n  - files: *a*a*a*a*b\n");
    expect(r.promises).toEqual([]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]!.line).toBe(1);
    expect(r.errors[0]!.message).toMatch(/too many \* wildcards/);
  });
});
