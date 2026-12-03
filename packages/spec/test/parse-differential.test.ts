import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePromisesMarkdown, validatePromiseRecord, type PromiseRecord } from "../src/index.js";

// ---------------------------------------------------------------------------
// REFERENCE ORACLE: parsePromisesMarkdown as it was before the super-linear
// regexes were removed (packages/spec/src/parse.ts at 6412ba6), copied verbatim
// apart from names. It shares validatePromiseRecord with the new code, so this
// test isolates the parser. Do not "fix" it: it is slow on purpose.
// ---------------------------------------------------------------------------

interface PromiseParseError {
  /** 1-based line in the file */
  line: number;
  message: string;
}

interface ParseResult {
  promises: PromiseRecord[];
  errors: PromiseParseError[];
}

const ID = /^[a-z0-9][a-z0-9._-]*$/;
const KEY = /^[A-Za-z_][\w.-]*$/;
const TOP_FIELDS = ["promise", "source", "severity", "owner", "enforce", "value", "scope", "anchors"];
const ANCHOR_FIELDS = ["files", "symbols", "keys", "literals", "ignore", "comments", "headings", "confirmed"];

/** Split on commas that are not inside backticks. Backticks are kept. */
function splitList(value: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inTicks = false;
  for (const ch of value) {
    if (ch === "`") inTicks = !inTicks;
    if (ch === "," && !inTicks) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Strip backticks wrapping a whole item: `a, b` -> a, b */
function unwrap(s: string): string {
  return s.length >= 2 && s.startsWith("`") && s.endsWith("`") && !s.slice(1, -1).includes("`") ? s.slice(1, -1) : s;
}

function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length]![b.length]!;
}

function suggest(name: string, known: string[]): string {
  const best = known.map((k) => [k, distance(name.toLowerCase(), k)] as const).sort((x, y) => x[1] - y[1])[0];
  return best && best[1] <= 2 ? ` Did you mean "${best[0]}"?` : "";
}

interface Field {
  value: string;
  line: number;
}
interface Section {
  id: string;
  line: number;
  fields: Map<string, Field>;
  anchors: Map<string, Field>;
  lastTop?: string;
}

function coerce(v: string): string | number | boolean {
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

function parseMap(f: Field, name: string, typed: boolean, err: (line: number, m: string) => void) {
  const out: Record<string, string | number | boolean> = {};
  for (const item of splitList(f.value)) {
    const eq = item.indexOf("=");
    const k = eq === -1 ? "" : item.slice(0, eq).trim();
    if (eq === -1 || !KEY.test(k)) {
      err(f.line, `"${name}" entries must look like key = value (got "${item}")`);
      continue;
    }
    const raw = unwrap(item.slice(eq + 1).trim());
    out[k] = typed ? coerce(raw) : raw;
  }
  return out;
}

/**
 * Parse a PROMISES.md document. Never throws: problems come back as `errors`
 * with line numbers, and only fully valid promises are returned in `promises`.
 *
 * Format: each `## <id>` section is one promise, described by `- field: value`
 * bullets (`anchors` has nested bullets). Other prose and HTML comments are ignored.
 * See docs/promises-format.md.
 */
function parsePromisesMarkdownReference(text: string): ParseResult {
  const errors: PromiseParseError[] = [];
  const err = (line: number, message: string) => errors.push({ line, message });
  const promises: PromiseRecord[] = [];
  const seen = new Map<string, number>();

  // Blank out HTML comments but keep line numbers.
  const cleaned = text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ""));
  const lines = cleaned.split(/\r?\n/);

  let sec: Section | undefined;
  const finish = () => {
    if (!sec) return;
    const s = sec;
    sec = undefined;
    const before = errors.length;
    const get = (k: string) => s.fields.get(k);
    const rec: Record<string, unknown> = { id: s.id };
    for (const k of ["promise", "source"]) {
      const f = get(k);
      if (!f || !f.value) err(s.line, `promise "${s.id}" is missing required field "${k}"`);
      else rec[k] = f.value;
    }
    const sev = get("severity");
    if (!sev) err(s.line, `promise "${s.id}" is missing required field "severity"`);
    else if (!["block", "review", "info"].includes(sev.value)) err(sev.line, `"severity" must be block, review or info (got "${sev.value}")`);
    else rec.severity = sev.value;
    const owner = get("owner");
    if (owner) rec.owner = owner.value;
    const enf = get("enforce");
    if (enf) {
      if (enf.value !== "true" && enf.value !== "false") err(enf.line, `"enforce" must be true or false (got "${enf.value}")`);
      else {
        rec.enforce = enf.value === "true";
        if (rec.enforce && sev?.value !== "block") err(enf.line, `"enforce: true" only applies to severity: block`);
      }
    }
    const val = get("value");
    if (val) rec.value = parseMap(val, "value", true, err);
    const scope = get("scope");
    if (scope) rec.scope = parseMap(scope, "scope", false, err);
    if (s.anchors.size > 0) {
      const a: Record<string, unknown> = {};
      for (const [k, f] of s.anchors) {
        if (k === "comments" || k === "headings") {
          if (f.value !== "include") err(f.line, `"${k}" must be include (got "${f.value}")`);
          else a[k] = "include";
        } else if (k === "confirmed") {
          if (f.value !== "true" && f.value !== "false") err(f.line, `"confirmed" must be true or false (got "${f.value}")`);
          else a.confirmed = f.value === "true";
        } else a[k] = splitList(f.value).map(k === "literals" ? (x) => x : unwrap);
      }
      rec.anchors = a;
    }
    if (errors.length === before) {
      try {
        promises.push(validatePromiseRecord(rec, "promise"));
      } catch (e) {
        err(s.line, (e as Error).message);
      }
    }
  };

  lines.forEach((raw, idx) => {
    const n = idx + 1;
    const h = /^##(?!#)\s+(.*?)\s*$/.exec(raw);
    if (h) {
      finish();
      const id = h[1]!.replace(/`/g, "");
      if (!ID.test(id)) {
        err(n, `invalid promise id "${id}": use lowercase letters, digits, "-", "_" or "." (e.g. refund-window-annual)`);
        sec = undefined;
        return;
      }
      if (seen.has(id)) err(n, `duplicate promise id "${id}" (first defined on line ${seen.get(id)})`);
      seen.set(id, n);
      sec = { id, line: n, fields: new Map(), anchors: new Map() };
      return;
    }
    if (!sec) return;
    const m = /^(\s*)[-*]\s+([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(raw);
    if (!m) return; // prose
    const indent = m[1]!.length;
    const key = m[2]!;
    const value = m[3]!;
    if (indent < 2) {
      if (!TOP_FIELDS.includes(key)) return err(n, `unknown field "${key}" in "${sec.id}".${suggest(key, TOP_FIELDS)}`);
      if (sec.fields.has(key)) return err(n, `duplicate field "${key}" in "${sec.id}"`);
      if (key === "anchors" && value) return err(n, `"anchors" takes nested bullets (- files: ..., - literals: ...), not an inline value`);
      sec.lastTop = key;
      sec.fields.set(key, { value, line: n });
    } else if (sec.lastTop === "anchors") {
      if (!ANCHOR_FIELDS.includes(key)) return err(n, `unknown anchor "${key}" in "${sec.id}".${suggest(key, ANCHOR_FIELDS)}`);
      if (sec.anchors.has(key)) return err(n, `duplicate anchor "${key}" in "${sec.id}"`);
      sec.anchors.set(key, { value, line: n });
    } else {
      err(n, `nested bullet "${key}" in "${sec.id}" is only allowed under "anchors"`);
    }
  });
  finish();
  return { promises, errors };
}

// ---------------------------------------------------------------------------
// Differential test
// ---------------------------------------------------------------------------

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

const REPO = resolve(import.meta.dirname, "../../..");

function collectMarkdown(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "dist" || name === ".next") continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) collectMarkdown(full, out);
    else if (/\.md$/i.test(name)) out.push(full);
  }
  return out;
}

/** Every markdown file in the repo (examples, docs, eval corpus, READMEs) plus the template literals of the spec and core tests. */
function seedTexts(): string[] {
  const texts = collectMarkdown(REPO).map((f) => readFileSync(f, "utf8"));
  for (const f of ["packages/spec/test/parse.test.ts", "packages/core/test/promises-md.test.ts"]) {
    for (const m of readFileSync(join(REPO, f), "utf8").matchAll(/`((?:[^`\\]|\\.)*)`/g)) {
      texts.push(m[1]!.replace(/\\`/g, "`").replace(/\\\\/g, "\\"));
    }
  }
  return texts;
}

const WS_CHARS = [" ", "  ", "\t", "\r", " ", " ", " ", "　", "﻿", "\v", "\f", " "];
const FRAGMENTS = [
  "## ", "##", "###", "## `", "- ", "* ", "  - ", "    - ", "\t- ", "-", "- promise: ", "- source: ", "- severity: block", "- severity: review",
  "- enforce: true", "- enforce: false", "- anchors:", "  - files: ", "  - symbols: ", "  - keys: ", "  - literals: ", "  - ignore: ", "  - comments: include",
  "  - headings: include", "  - confirmed: true", "- value: a = 1, b = `x, y`", "- scope: plan = annual", "- owner: ", "<!--", "-->", "<!-->", "<!---->", "`",
  ":", ", ", "refund-window", "Refund_Window", "a.b-c", "30", "near refund|window", " in src/**", "src/**", "**/*.ts", "UPPER", "ünï", "\u{1F600}", "x".repeat(40),
  "- promis: typo", "- sevrity: block", "- Severity: block", "nested", "\n", "\n", "\n", "\r\n", "\r", " ",
];

function randomText(rnd: () => number): string {
  const n = 1 + Math.floor(rnd() * 40);
  let s = "";
  for (let i = 0; i < n; i++) {
    const r = rnd();
    if (r < 0.55) s += FRAGMENTS[Math.floor(rnd() * FRAGMENTS.length)]!;
    else if (r < 0.8) s += WS_CHARS[Math.floor(rnd() * WS_CHARS.length)]!.repeat(1 + Math.floor(rnd() * 3));
    else if (r < 0.9) s += "\n";
    else s += String.fromCharCode(32 + Math.floor(rnd() * 95));
  }
  return s;
}

function mutate(text: string, rnd: () => number): string {
  let s = text;
  const edits = 1 + Math.floor(rnd() * 6);
  for (let e = 0; e < edits; e++) {
    const pos = Math.floor(rnd() * (s.length + 1));
    const r = rnd();
    if (r < 0.25) s = s.slice(0, pos) + s.slice(pos + 1 + Math.floor(rnd() * 8));
    else if (r < 0.5) s = s.slice(0, pos) + FRAGMENTS[Math.floor(rnd() * FRAGMENTS.length)] + s.slice(pos);
    else if (r < 0.75) s = s.slice(0, pos) + WS_CHARS[Math.floor(rnd() * WS_CHARS.length)]!.repeat(1 + Math.floor(rnd() * 4)) + s.slice(pos);
    else if (r < 0.9) {
      const end = Math.min(s.length, pos + Math.floor(rnd() * 60));
      s = s.slice(0, pos) + s.slice(pos, end) + s.slice(pos, end) + s.slice(end);
    } else s = s.slice(0, pos);
  }
  return s;
}

function same(text: string): void {
  const expected = parsePromisesMarkdownReference(text);
  const actual = parsePromisesMarkdown(text);
  // JSON equality is byte-level for these plain data structures and catches key order too.
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
}

describe("parsePromisesMarkdown: differential against the pre-fix implementation", () => {
  const seeds = seedTexts();

  it("finds the repo's examples and fixtures to compare on", () => {
    expect(seeds.length).toBeGreaterThan(20);
    expect(seeds.some((t) => t.includes("anchors:"))).toBe(true);
  });

  it("is identical on every markdown file and test fixture in the repo", () => {
    for (const t of seeds) same(t);
  });

  it("is identical on every line-prefix and truncation of the examples", () => {
    for (const t of seeds.filter((x) => x.includes("## ")).slice(0, 12)) {
      const lines = t.split("\n");
      for (let i = 0; i <= lines.length; i++) same(lines.slice(0, i).join("\n"));
      for (let i = 0; i < Math.min(t.length, 600); i += 7) same(t.slice(0, i));
    }
  });

  it("is identical on 6000 seeded random documents", () => {
    const rnd = mulberry32(0xd1f1a);
    for (let i = 0; i < 6000; i++) same(randomText(rnd));
  });

  it("is identical on 6000 seeded mutations of real documents", () => {
    const rnd = mulberry32(0xbeef);
    for (let i = 0; i < 6000; i++) same(mutate(seeds[Math.floor(rnd() * seeds.length)]!, rnd));
  });

  it("is identical on whitespace and terminator edge cases around headings, bullets and comments", () => {
    const cases: string[] = [];
    for (const a of WS_CHARS) {
      for (const b of WS_CHARS) {
        cases.push(`##${a}id${b}\n- promise: x\n- source: y\n- severity: info\n`);
        cases.push(`##${a}${b}\n`);
        cases.push(`## ok\n${a}- promise:${b}x${a}${b}\n- source:${a}y\n- severity:${b}info${a}\n`);
        cases.push(`## ok\n- promise: a${a}b${b}c\n- source: y\n- severity: info\n`);
        cases.push(`## a${a}b\n`);
        cases.push(`##${a}\n## ok\n-${a}promise${b}:\n`);
      }
    }
    cases.push("##", "## ", "##\n", "###", "### x", "## x\n- promise", "<!--", "<!-->", "<!---->x-->", "<!-- a --> <!-- b", "a<!--\n\n-->b<!--\r\n-->", "<!-- -->-->");
    for (const t of cases) same(t);
  });

  it("returns valid records for the repo examples (the comparison is not comparing two empties)", () => {
    const ex = parsePromisesMarkdown(readFileSync(join(REPO, "examples/PROMISES.md"), "utf8"));
    expect(ex.errors).toEqual([]);
    expect(ex.promises.length).toBeGreaterThan(0);
    for (const p of ex.promises as PromiseRecord[]) expect(validatePromiseRecord(p)).toBe(p);
  });
});
