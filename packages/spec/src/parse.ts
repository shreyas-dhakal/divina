import type { PromiseRecord } from "./index.js";
import { validatePromiseRecord } from "./validate.js";

export interface PromiseParseError {
  /** 1-based line in the file */
  line: number;
  message: string;
}

export interface ParseResult {
  promises: PromiseRecord[];
  errors: PromiseParseError[];
}

const ID = /^[a-z0-9][a-z0-9._-]*$/;
const KEY = /^[A-Za-z_][\w.-]*$/;
const TOP_FIELDS = ["promise", "source", "severity", "owner", "enforce", "value", "scope", "anchors"];
const ANCHOR_FIELDS = ["files", "symbols", "keys", "literals", "ignore", "comments", "headings", "confirmed"];

/** Split on commas that are not inside backticks. Backticks are kept. */
export function splitList(value: string): string[] {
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
export function parsePromisesMarkdown(text: string): ParseResult {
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
