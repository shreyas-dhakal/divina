import { parseLiteralAnchor } from "@getdivina/spec";
import { compileGlob } from "./glob.js";
import { effectiveChangedLines, type ChangedLines } from "./lines.js";
import type { Detect, Diff, DiffFile, Match, MatchReason, PromiseRecord, PromisesForFiles } from "./index.js";

const isWordCode = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95; // [A-Za-z0-9_]
const isDigitCode = (c: number) => c >= 48 && c <= 57;

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * True if the character code `ch` counts as part of a "word" next to an anchor edge `edge`
 * (the anchor's first/last char code). NaN stands for "no character" (past either end of the line).
 */
function glues(ch: number, edge: number, neighbour: number): boolean {
  if (Number.isNaN(ch)) return false;
  if (isWordCode(ch)) return isWordCode(edge); // only guard when the anchor edge is itself a word char
  // Decimal point inside a number: "30" must not match in "30.5" or "1.30".
  return ch === 46 && isDigitCode(edge) && isDigitCode(neighbour);
}

/**
 * Whole-word substring test. The anchor must not be glued to adjacent word
 * characters, so "30" does not match "130" or "30d", but does match "days: 30,".
 */
export function containsWord(line: string, anchor: string): boolean {
  if (anchor.length === 0) return false;
  const first = anchor.charCodeAt(0);
  const last = anchor.charCodeAt(anchor.length - 1);
  let from = 0;
  for (;;) {
    const i = line.indexOf(anchor, from);
    if (i === -1) return false;
    const end = i + anchor.length;
    if (!glues(line.charCodeAt(i - 1), first, line.charCodeAt(i - 2)) && !glues(line.charCodeAt(end), last, line.charCodeAt(end + 1))) return true;
    from = i + 1;
  }
}

function isIgnoredBy(globs: string[] | undefined): (path: string) => boolean {
  const matchers = (globs ?? []).filter(Boolean).map((g) => compileGlob(g, { dot: true }));
  return (path) => matchers.some((m) => m(normalizePath(path)));
}

/**
 * A literal anchor (`text [near a|b] [in glob]`) split into a per-file test
 * (the `in` glob, evaluated once per file) and a per-line test.
 */
function literalMatcher(raw: string): { fileOk: (path: string) => boolean; lineOk: (line: string) => boolean } {
  let lit;
  try {
    lit = parseLiteralAnchor(raw);
  } catch {
    // Not valid grammar (record built without validation): treat as plain text.
    lit = { text: raw, near: [] as string[], in: undefined };
  }
  const inGlob = lit.in ? compileGlob(lit.in, { dot: true }) : undefined;
  return {
    fileOk: (path) => !inGlob || inGlob(normalizePath(path)),
    lineOk: (line) => {
      if (!containsWord(line, lit.text)) return false;
      if (lit.near.length === 0) return true;
      const lower = line.toLowerCase();
      return lit.near.some((w) => lower.includes(w));
    },
  };
}

function fileReasons(globs: string[] | undefined, paths: string[]): MatchReason[] {
  const out: MatchReason[] = [];
  for (const glob of globs ?? []) {
    if (!glob) continue;
    const isMatch = compileGlob(glob, { dot: true });
    for (const path of paths) {
      if (isMatch(normalizePath(path))) out.push({ kind: "file", anchor: glob, path });
    }
  }
  return out;
}

/**
 * The changed lines of each file, computed once per `detect` call. Whitespace
 * cancelling and comment detection touch every line, so redoing them for every
 * anchor made the cost anchors x lines instead of lines.
 */
class ChangedLinesCache {
  private readonly cache = new Map<DiffFile, { effective: ChangedLines; all: string[] }>();
  constructor(private readonly comments?: "include") {}
  get(file: DiffFile): { effective: ChangedLines; all: string[] } {
    let entry = this.cache.get(file);
    if (!entry) {
      const effective = effectiveChangedLines(file, this.comments);
      entry = { effective, all: effective.added.concat(effective.removed) };
      this.cache.set(file, entry);
    }
    return entry;
  }
}

/** Headings of hunks that have a real change, for symbol anchors that did not already match a changed line. */
function headingReasons(file: DiffFile, anchor: string, cache: ChangedLinesCache): MatchReason[] {
  const { effective, all } = cache.get(file);
  const direct = all.some((line) => containsWord(line, anchor));
  if (direct) return [];
  return effective.headings
    .filter((heading) => containsWord(heading, anchor))
    .map((heading) => ({ kind: "symbol", anchor, path: file.path, line: heading, via: "hunk-heading" }));
}

/**
 * Deterministic detector (no LLM). Returns one {@link Match} per promise the
 * diff touches, with every reason: `files` globs against changed paths, and
 * `symbols` / `keys` / `literals` as whole-word matches against both added and
 * removed lines (so deleting a `30` still counts). Removed/added line pairs
 * that differ only in whitespace are ignored (see normalizeWhitespace), and so
 * are changed lines that are only a comment unless `anchors.comments` is
 * "include". `files` anchors are never affected by either rule. With
 * `anchors.headings: "include"`, `symbols` also match the heading of a hunk
 * that has a real change (reason `via: "hunk-heading"`). Literals may carry `near`
 * and `in` constraints (see parseLiteralAnchor). Files matching `ignore` globs
 * are skipped. Promises without anchors never match.
 */
export const detect: Detect = (promises: PromiseRecord[], diff: Diff): Match[] => {
  const matches: Match[] = [];
  for (const p of promises) {
    const a = p.anchors;
    if (!a) continue;
    const ignored = isIgnoredBy(a.ignore);
    const files = diff.files.filter((f) => !ignored(f.path));
    const reasons = fileReasons(a.files, files.map((f) => f.path));
    const cache = new ChangedLinesCache(a.comments);
    const plain = [
      ["symbol", a.symbols],
      ["key", a.keys],
    ] as const;
    for (const [kind, anchors] of plain) {
      for (const anchor of anchors ?? []) {
        for (const file of files) {
          for (const line of cache.get(file).all) {
            if (containsWord(line, anchor)) reasons.push({ kind, anchor, path: file.path, line });
          }
          if (kind === "symbol" && a.headings === "include") {
            for (const reason of headingReasons(file, anchor, cache)) reasons.push(reason);
          }
        }
      }
    }
    for (const anchor of a.literals ?? []) {
      const { fileOk, lineOk } = literalMatcher(anchor);
      for (const file of files) {
        if (!fileOk(file.path)) continue;
        for (const line of cache.get(file).all) {
          if (lineOk(line)) reasons.push({ kind: "literal", anchor, path: file.path, line });
        }
      }
    }
    if (reasons.length > 0) matches.push({ promiseId: p.id, reasons });
  }
  return matches;
};

/**
 * Promises relevant to files about to be edited: same as {@link detect} but
 * only the `files` anchors are consulted, against the given paths.
 */
export const promisesForFiles: PromisesForFiles = (promises, paths) => {
  const matches: Match[] = [];
  for (const p of promises) {
    const ignored = isIgnoredBy(p.anchors?.ignore);
    const reasons = fileReasons(p.anchors?.files, paths.filter((path) => !ignored(path)));
    if (reasons.length > 0) matches.push({ promiseId: p.id, reasons });
  }
  return matches;
};
