import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detect, parseUnifiedDiff, type Diff, type PromiseRecord } from "../src/index.js";
import { effectiveChangedLines, normalizeWhitespace } from "../src/lines.js";
import { effectiveChangedLines as oldEffective, normalizeWhitespace as oldNormalize } from "./reference/lines.js";
import { parseUnifiedDiff as oldParse } from "./reference/diff.js";
import { detect as oldDetect, containsWord as oldContainsWord } from "./reference/detect.js";
import { containsWord } from "../src/detect.js";

/** The detector must give exactly the results it gave before the performance fixes. */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PATHS = ["src/billing/refund.ts", "a.py", "config/app.yml", "Makefile", "x.html", "src/a b.ts", "README.md", "lib/z.go", "t/é.rs", "tab\tname.ts", "q.sql", "w.php", "plain"];
const LINES = [
  "const refundDays = 30;", "  const refundDays = 30;", "const  refundDays   =  30 ;", "// refund 30 days", "# refund 30", "/* refund 30 */", "/*", " * refund 30", " */",
  "<!-- refund 30 -->", "<!--", "-->", "x = \"a  b\"", "x = 'a  b'", "x = `a   b", "REFUND_DAYS: 30", "    refund_window_days: 30", "\t\trefund_window_days: 30",
  "", "   ", "30.5", "130", "days = 30, grace", "grace period 7", "#!/bin/sh", "// eslint-disable-next-line", "return 30 // refund", "foo(bar)  ;", "a\\\"b  c\"", "\"unterminated   ",
  "refund window  30", "　x", "  - key: 30",
];
const HEADINGS = ["", "", "function refund()", "class Billing", "def window():"];

function rnd<T>(r: () => number, xs: T[]): T {
  return xs[Math.floor(r() * xs.length)]!;
}

function patch(r: () => number): string {
  let out = "";
  const files = 1 + Math.floor(r() * 3);
  for (let f = 0; f < files; f++) {
    const path = rnd(r, PATHS);
    out += `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
    const hunks = 1 + Math.floor(r() * 3);
    for (let h = 0; h < hunks; h++) {
      const body: string[] = [];
      const blocks = 1 + Math.floor(r() * 4);
      let rem = 0;
      let add = 0;
      for (let b = 0; b < blocks; b++) {
        if (r() < 0.5) {
          body.push(" " + rnd(r, LINES));
          rem++;
          add++;
        }
        const nr = Math.floor(r() * 4);
        const na = Math.floor(r() * 4);
        for (let i = 0; i < nr; i++) (body.push("-" + rnd(r, LINES)), rem++);
        for (let i = 0; i < na; i++) (body.push("+" + rnd(r, LINES)), add++);
      }
      // Sometimes lie about the counts so the "content that looks like a header" paths run too.
      if (r() < 0.1) rem += Math.floor(r() * 3);
      const heading = rnd(r, HEADINGS);
      out += `@@ -1,${rem} +1,${add} @@${heading ? " " + heading : ""}\n${body.join("\n")}${body.length ? "\n" : ""}`;
    }
  }
  return r() < 0.2 ? out.replace(/\n/g, "\r\n") : out;
}

function promises(r: () => number): PromiseRecord[] {
  const pick = <T>(xs: T[], n: number) => Array.from({ length: Math.floor(r() * (n + 1)) }, () => rnd(r, xs));
  return Array.from({ length: 4 }, (_, i) => ({
    id: `p${i}`, promise: "p", source: "s", severity: "review" as const,
    anchors: {
      files: pick(["src/billing/**", "**/*.yml", "*.py", "Makefile", "**/*.md"], 2),
      symbols: pick(["refundDays", "refund", "window", "30", "refund()"], 2),
      keys: pick(["refund_window_days", "REFUND_DAYS"], 1),
      literals: pick(["30 near refund|window", "30", "30 in **/*.ts", "`grace period`", "7 near grace in src/**"], 2),
      ignore: pick(["**/*.md", "t/**"], 1),
      ...(r() < 0.3 ? { comments: "include" as const } : {}),
      ...(r() < 0.3 ? { headings: "include" as const } : {}),
    },
  }));
}

const json = (v: unknown) => JSON.stringify(v);

describe("differential: core behaviour is unchanged by the performance fixes", () => {
  it("parseUnifiedDiff, detect and effectiveChangedLines agree on 3000 seeded random patches", () => {
    const r = mulberry32(0x5eed);
    for (let i = 0; i < 3000; i++) {
      const text = patch(r);
      const diff = parseUnifiedDiff(text);
      expect(json(diff), text).toBe(json(oldParse(text)));
      const ps = promises(r);
      expect(json(detect(ps, diff)), text).toBe(json(oldDetect(ps, diff)));
      for (const file of diff.files) {
        for (const c of [undefined, "include" as const]) {
          expect(json(effectiveChangedLines(file, c))).toBe(json(oldEffective(file, c)));
        }
      }
    }
  });

  it("normalizeWhitespace agrees on every combination of line and path", () => {
    for (const path of ["", ...PATHS]) for (const l of LINES) expect(normalizeWhitespace(l, path)).toBe(oldNormalize(l, path));
  });

  it("agrees on the fixture diff and on blocks that reorder, duplicate and swap lines", () => {
    const fixture = readFileSync(new URL("./fixtures/rename-and-more.diff", import.meta.url), "utf8");
    expect(json(parseUnifiedDiff(fixture))).toBe(json(oldParse(fixture)));
    const r = mulberry32(7);
    const words = ["a", " a", "a ", "b", "c  c", "", "  "];
    for (let i = 0; i < 2000; i++) {
      const rem = Array.from({ length: Math.floor(r() * 8) }, () => rnd(r, words));
      const add = Array.from({ length: Math.floor(r() * 8) }, () => rnd(r, words));
      const diff: Diff = { files: [{ path: rnd(r, PATHS), added: add, removed: rem, hunks: [{ blocks: [{ removed: rem, added: add }], heading: "h" }] }] };
      expect(json(effectiveChangedLines(diff.files[0]!))).toBe(json(oldEffective(diff.files[0]!)));
    }
  });

  it("agrees on paths with tabs and line separators", () => {
    const names = ["a\tb", "a\t", "a\t\rb\t", "a\r\tb", "\t\t\t", "a \tb\tc", "a\tb c\td", "a\tb\tc ", "x\t\t\r\t"];
    for (const n of names) {
      const t = `--- a/${n}\n+++ b/${n}\n@@ -1 +1 @@\n-x\n+y\n`;
      expect(json(parseUnifiedDiff(t))).toBe(json(oldParse(t)));
      const g = `diff --git a/${n} b/${n}\nrename to ${n}\n`;
      expect(json(parseUnifiedDiff(g))).toBe(json(oldParse(g)));
    }
  });

  it("containsWord agrees on random lines and anchors drawn from a small gluing alphabet", () => {
    const r = mulberry32(99);
    const alphabet = ["3", "0", ".", "a", "_", " ", "-", "\u00e9", "\u{1F600}", "30", "a.b"];
    const gen = (max: number) => Array.from({ length: Math.floor(r() * max) }, () => rnd(r, alphabet)).join("");
    for (let i = 0; i < 20000; i++) {
      const line = gen(14);
      const anchor = gen(4);
      expect(containsWord(line, anchor), `${JSON.stringify(line)} ${JSON.stringify(anchor)}`).toBe(oldContainsWord(line, anchor));
    }
  });
});
