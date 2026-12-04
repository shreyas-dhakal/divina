// Reference copy of packages/core/src/detect.ts at 6412ba6 (before the super-linear fixes). Used only as a differential oracle; do not edit.
import { parseLiteralAnchor } from "@getdivina/spec";
import picomatch from "picomatch";
import { effectiveChangedLines } from "./lines.js";
import type { Detect, Diff, DiffFile, Match, MatchReason, PromiseRecord, PromisesForFiles } from "../../src/index.js";

const WORD = /[A-Za-z0-9_]/;
const DIGIT = /[0-9]/;

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** True if `ch` counts as part of a "word" next to an anchor edge `edge` (the anchor's first/last char). */
function glues(ch: string | undefined, edge: string, neighbour: string | undefined): boolean {
  if (ch === undefined) return false;
  if (WORD.test(ch)) return WORD.test(edge); // only guard when the anchor edge is itself a word char
  // Decimal point inside a number: "30" must not match in "30.5" or "1.30".
  if (ch === "." && DIGIT.test(edge) && neighbour !== undefined && DIGIT.test(neighbour)) return true;
  return false;
}

/**
 * Whole-word substring test. The anchor must not be glued to adjacent word
 * characters, so "30" does not match "130" or "30d", but does match "days: 30,".
 */
export function containsWord(line: string, anchor: string): boolean {
  if (anchor.length === 0) return false;
  const first = anchor[0]!;
  const last = anchor[anchor.length - 1]!;
  let from = 0;
  for (;;) {
    const i = line.indexOf(anchor, from);
    if (i === -1) return false;
    const end = i + anchor.length;
    const before = line[i - 1];
    const after = line[end];
    if (!glues(before, first, line[i - 2]) && !glues(after, last, line[end + 1])) return true;
    from = i + 1;
  }
}

function isIgnoredBy(globs: string[] | undefined): (path: string) => boolean {
  const matchers = (globs ?? []).filter(Boolean).map((g) => picomatch(g, { dot: true }));
  return (path) => matchers.some((m) => m(normalizePath(path)));
}

/** Does `line` of `path` satisfy a literal anchor (`text [near a|b] [in glob]`)? */
function literalMatcher(raw: string): (path: string, line: string) => boolean {
  let lit;
  try {
    lit = parseLiteralAnchor(raw);
  } catch {
    // Not valid grammar (record built without validation): treat as plain text.
    lit = { text: raw, near: [] as string[], in: undefined };
  }
  const inGlob = lit.in ? picomatch(lit.in, { dot: true }) : undefined;
  return (path, line) => {
    if (inGlob && !inGlob(normalizePath(path))) return false;
    if (!containsWord(line, lit.text)) return false;
    if (lit.near.length === 0) return true;
    const lower = line.toLowerCase();
    return lit.near.some((w) => lower.includes(w));
  };
}

function fileReasons(globs: string[] | undefined, paths: string[]): MatchReason[] {
  const out: MatchReason[] = [];
  for (const glob of globs ?? []) {
    if (!glob) continue;
    const isMatch = picomatch(glob, { dot: true });
    for (const path of paths) {
      if (isMatch(normalizePath(path))) out.push({ kind: "file", anchor: glob, path });
    }
  }
  return out;
}

function changedLines(file: DiffFile, comments?: "include"): string[] {
  const { added, removed } = effectiveChangedLines(file, comments);
  return [...added, ...removed];
}

/** Headings of hunks that have a real change, for symbol anchors that did not already match a changed line. */
function headingReasons(file: DiffFile, anchor: string, comments?: "include"): MatchReason[] {
  const direct = changedLines(file, comments).some((line) => containsWord(line, anchor));
  if (direct) return [];
  return effectiveChangedLines(file, comments).headings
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
    const plain = [
      ["symbol", a.symbols],
      ["key", a.keys],
    ] as const;
    for (const [kind, anchors] of plain) {
      for (const anchor of anchors ?? []) {
        for (const file of files) {
          for (const line of changedLines(file, a.comments)) {
            if (containsWord(line, anchor)) reasons.push({ kind, anchor, path: file.path, line });
          }
          if (kind === "symbol" && a.headings === "include") reasons.push(...headingReasons(file, anchor, a.comments));
        }
      }
    }
    for (const anchor of a.literals ?? []) {
      const matches = literalMatcher(anchor);
      for (const file of files) {
        for (const line of changedLines(file, a.comments)) {
          if (matches(file.path, line)) reasons.push({ kind: "literal", anchor, path: file.path, line });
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
