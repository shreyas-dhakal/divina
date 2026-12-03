import { describe, expect, it } from "vitest";
import { detect, parseUnifiedDiff, promisesForFiles, type Diff, type PromiseRecord } from "../src/index.js";
import { containsWord } from "../src/detect.js";
import { normalizeWhitespace } from "../src/lines.js";

/**
 * Adversarial-input timing tests (see packages/spec/test/perf-parse.test.ts for the method):
 * 10x the input must take under 30x the time (quadratic code is ~100x), and 1 MB of
 * hostile input must finish under 1000 ms.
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

function expectLinear<T>(name: string, make: (n: number) => T, run: (input: T) => unknown, opts: { small?: number; big?: number; ceiling?: number } = {}): void {
  const small = opts.small ?? 100_000;
  const big = opts.big ?? MB;
  it(`${name}: 10x input stays near-linear and ${big === MB ? "1 MB" : big} is under ${opts.ceiling ?? CEILING_MS} ms`, { retry: RETRIES }, () => {
    const a = make(small);
    const b = make(small * 10);
    run(a);
    const ta = Math.max(time(() => run(a)), TIME_FLOOR_MS);
    const tb = time(() => run(b));
    expect(tb / ta, `${name}: ${ta.toFixed(1)} ms -> ${tb.toFixed(1)} ms`).toBeLessThan(30);
    const input = make(big);
    expect(time(() => run(input)), `${name} at size ${big}`).toBeLessThan(opts.ceiling ?? CEILING_MS);
  });
}

const promise = (anchors: PromiseRecord["anchors"]): PromiseRecord => ({ id: "p", promise: "p", source: "s", severity: "review", anchors });
const oneFile = (path: string, added: string[], removed: string[] = []): Diff => ({ files: [{ path, added, removed }] });
const ANCHORS = promise({
  symbols: ["refundDays", "window"], keys: ["refund_window_days"], literals: ["30 near refund|window", "30 in **/*.ts"], files: ["src/billing/**", "**/*.yml"], ignore: ["**/*.test.*"], headings: "include",
});
const spaces = (n: number) => " ".repeat(n);

describe("perf: containsWord and detect on huge lines", () => {
  expectLinear("1 MB line of the anchor's first character", (n) => "3".repeat(n), (l) => containsWord(l, "30"));
  expectLinear("1 MB line of overlapping, glued matches", (n) => "a".repeat(n), (l) => containsWord(l, "aa"));
  expectLinear("1 MB line, long anchor that nearly matches everywhere", (n) => "a".repeat(n), (l) => containsWord(l, "a".repeat(200) + "b"));
  expectLinear("1 MB line, long anchor matching everywhere but glued", (n) => "a".repeat(n), (l) => containsWord(l, "a".repeat(200)), { ceiling: 400 });
  expectLinear("1 MB line with decimals", (n) => "1.30".repeat(n / 4), (l) => containsWord(l, "30"));
  expectLinear("detect: all anchor kinds on a 1 MB changed line", (n) => oneFile("src/billing/x.ts", ["refundDays 30 window ".repeat(n / 21)]), (d) => detect([ANCHORS], d));
  expectLinear("detect: 1 MB line of whitespace", (n) => oneFile("src/billing/x.ts", [spaces(n) + "x"], [spaces(n) + "y"]), (d) => detect([ANCHORS], d));
  expectLinear("detect: 1 MB line of unterminated quote and spaces", (n) => oneFile("a.ts", ["x = '" + spaces(n)], ["x = '" + spaces(n)]), (d) => detect([ANCHORS], d));
  expectLinear("detect: 1 MB comment line", (n) => oneFile("a.ts", ["// " + spaces(n)]), (d) => detect([ANCHORS], d));
  expectLinear("detect: 1 MB directive-like comment line", (n) => oneFile("a.ts", ["//" + spaces(n) + "x"]), (d) => detect([ANCHORS], d));
  expectLinear("detect: 1 MB html comment opener line", (n) => oneFile("a.html", ["<!--" + spaces(n)]), (d) => detect([ANCHORS], d));
  expectLinear("normalizeWhitespace: 1 MB of alternating quotes and spaces", (n) => "' ".repeat(n / 2), (l) => normalizeWhitespace(l, "a.py"));
});

describe("perf: many lines", () => {
  const hunk = (removed: string[], added: string[]): Diff => ({
    files: [{ path: "src/a.ts", added, removed, hunks: [{ heading: "fn", blocks: [{ removed, added }] }] }],
  });
  const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} line ${i} refundDays`);
  expectLinear("one block replacing every line with a different line", (n) => hunk(lines(n / 20, "old"), lines(n / 20, "new")), (d) => detect([ANCHORS], d), { small: 200_000, big: 2 * MB, ceiling: 1500 });
  expectLinear("one block of identical removed and added lines", (n) => hunk(lines(n / 20, "same"), lines(n / 20, "same")), (d) => detect([ANCHORS], d), { small: 200_000, big: 2 * MB, ceiling: 1500 });
  expectLinear("one block of one repeated line", (n) => hunk(Array(n / 8).fill("same x"), Array(n / 8).fill("other x")), (d) => detect([ANCHORS], d), { small: 200_000, big: 2 * MB, ceiling: 1500 });
  expectLinear("many promises with many anchors share one pass over the lines", (n) => oneFile("src/a.ts", lines(n / 20, "x")),
    (d) => detect(Array.from({ length: 20 }, (_, i) => promise({ symbols: ["refundDays"], literals: [`${i} near refund`], keys: [`k${i}`] })), d), { small: 200_000, big: 2 * MB, ceiling: 2500 });
  expectLinear("many hunk headings that all match (no spread of a huge array)", (n) => {
    const hunks = Array.from({ length: n / 30 }, () => ({ heading: "refundDays()", blocks: [{ removed: ["a"], added: ["b"] }] }));
    return { files: [{ path: "src/a.ts", added: hunks.map(() => "b"), removed: hunks.map(() => "a"), hunks }] } as Diff;
  }, (d) => detect([promise({ symbols: ["refundDays"], headings: "include" })], d), { small: 200_000, big: 2 * MB, ceiling: 1500 });
  expectLinear("many files", (n) => ({ files: Array.from({ length: n / 40 }, (_, i) => ({ path: `src/billing/f${i}.ts`, added: ["refundDays"], removed: [] })) }),
    (d) => detect([ANCHORS], d), { small: 200_000, big: 2 * MB, ceiling: 1500 });
});

describe("perf: parseUnifiedDiff", () => {
  const spaces2 = (n: number) => " ".repeat(n);
  expectLinear("path with many tabs then a carriage return", (n) => `--- a/${"\t".repeat(n)}\rx\n+++ b/${"\t".repeat(n)}\rx\n@@ -1 +1 @@\n-a\n+b\n`, parseUnifiedDiff);
  expectLinear("git header with a 1 MB path", (n) => `diff --git a/${"a".repeat(n)} b/${"a".repeat(n)}\n`, parseUnifiedDiff);
  expectLinear("git header with a 1 MB run of spaces", (n) => `diff --git a/x${spaces2(n)}b/y\n`, parseUnifiedDiff);
  expectLinear("git header with a 1 MB quoted path of backslashes", (n) => `diff --git "a/${"\\\\".repeat(n / 2)}" "b/x"\n`, parseUnifiedDiff);
  expectLinear("hunk header with 1 MB of digits", (n) => `--- a/x\n+++ b/x\n@@ -${"1".repeat(n)} +1 @@\n`, parseUnifiedDiff);
  expectLinear("hunk heading of 1 MB", (n) => `--- a/x\n+++ b/x\n@@ -1 +1 @@ ${spaces2(n)}h\n-a\n+b\n`, parseUnifiedDiff);
  expectLinear("1 MB of carriage returns", (n) => "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-" + "\r".repeat(n) + "a\n+b\n", parseUnifiedDiff);
  expectLinear("lines that are only a minus or a plus", (n) => "--- a/x\n+++ b/x\n@@ -1,100000 +1,100000 @@\n" + "-\n+\n".repeat(n / 4), parseUnifiedDiff);
  expectLinear("many files", (n) => "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n".repeat(n / 60), parseUnifiedDiff);
  expectLinear("many one-line hunks", (n) => "--- a/f\n+++ b/f\n" + "@@ -1 +1 @@ h\n-a\n+b\n".repeat(n / 20), parseUnifiedDiff);
  expectLinear("junk before the first header", (n) => "garbage line\n".repeat(n / 13), parseUnifiedDiff);
});

describe("perf: hostile globs and paths", () => {
  const detectFiles = (glob: string, path: string) => detect([promise({ files: [glob] })], oneFile(path, []));

  it("refuses a polynomial glob with a clear error instead of hanging", () => {
    expect(() => detectFiles("*a*a*a*a*a*a*a*b", "a".repeat(300))).toThrow(/too many \* wildcards/);
    expect(() => detectFiles("+(a*)+(a*)b", "a".repeat(30))).toThrow(/inside a \( \) group/);
    expect(() => detectFiles("a/**/a/**/a/**/b", "a/".repeat(100))).toThrow(/too many \*\* segments/);
    expect(() => detectFiles("x".repeat(600), "x")).toThrow(/too long/);
    expect(() => promisesForFiles([promise({ files: ["*a*a*a*a*b"] })], ["a"])).toThrow(/too many/);
    // An unvalidated literal whose `in` glob is refused falls back to plain text (as any invalid literal does): no glob is compiled.
    expect(detect([promise({ literals: ["1 in *a*a*a*a*b"] })], oneFile("a".repeat(300), ["1"]))).toEqual([]);
  });

  it("matches the worst glob that is still allowed against the worst allowed path quickly", () => {
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      detectFiles("*a*a*b", "a".repeat(255));
      detectFiles("**/*a*a*b", `${"a/".repeat(100)}${"a".repeat(255)}`);
      detectFiles("a/**/a/**/b", "a/".repeat(1000));
    }
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it("treats a path with an absurd segment or length as not matching, without scanning it with a glob", () => {
    const t0 = performance.now();
    expect(detectFiles("*a*a*b", "a".repeat(MB))).toEqual([]);
    expect(detectFiles("**", "a/".repeat(MB / 2))).toEqual([]);
    expect(detectFiles("**", "src/x.ts")).toHaveLength(1);
    expect(performance.now() - t0).toBeLessThan(CEILING_MS);
  });
});

describe("perf: a huge diff (about 70 MB, 1 million changed lines)", () => {
  it("parses and detects in seconds with bounded memory, with no cap needed", () => {
    const parts: string[] = [];
    for (let f = 0; f < 1000; f++) {
      parts.push(`diff --git a/src/f${f}.ts b/src/f${f}.ts\n--- a/src/f${f}.ts\n+++ b/src/f${f}.ts\n@@ -1,500 +1,500 @@ function fn${f}()`);
      for (let i = 0; i < 500; i++) {
        parts.push(`-  const value${i} = ${i}; // old refund window line number ${i} padded padded`);
        parts.push(`+  const value${i} = ${i + 1}; // new refund window line number ${i} padded padded`);
      }
    }
    const patch = parts.join("\n") + "\n";
    parts.length = 0;
    const rssBefore = process.memoryUsage().rss;
    let diff: Diff | undefined;
    const tParse = time(() => (diff = parseUnifiedDiff(patch)));
    expect(diff!.files).toHaveLength(1000);
    const tDetect = time(() => detect([promise({ symbols: ["value7"], literals: ["7 near refund in src/**"], keys: ["k"], files: ["src/billing/**"], headings: "include" })], diff!));
    expect(tParse, "parse").toBeLessThan(3000);
    expect(tDetect, "detect").toBeLessThan(8000);
    expect(process.memoryUsage().rss - rssBefore).toBeLessThan(1024 * MB);
  }, 120_000);
});
