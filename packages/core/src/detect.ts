import picomatch from "picomatch";
import type { Detect, Diff, Match, MatchReason, PromiseRecord, PromisesForFiles } from "./index.js";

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

/**
 * Deterministic detector (no LLM). Returns one {@link Match} per promise the
 * diff touches, with every reason: `files` globs against changed paths, and
 * `symbols` / `keys` / `literals` as whole-word matches against both added and
 * removed lines (so deleting a `30` still counts). Promises without anchors
 * never match.
 */
export const detect: Detect = (promises: PromiseRecord[], diff: Diff): Match[] => {
  const matches: Match[] = [];
  for (const p of promises) {
    const a = p.anchors;
    if (!a) continue;
    const reasons = fileReasons(a.files, diff.files.map((f) => f.path));
    const kinds = [
      ["symbol", a.symbols],
      ["key", a.keys],
      ["literal", a.literals],
    ] as const;
    for (const [kind, anchors] of kinds) {
      for (const anchor of anchors ?? []) {
        for (const file of diff.files) {
          for (const line of [...file.added, ...file.removed]) {
            if (containsWord(line, anchor)) reasons.push({ kind, anchor, path: file.path, line });
          }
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
    const reasons = fileReasons(p.anchors?.files, paths);
    if (reasons.length > 0) matches.push({ promiseId: p.id, reasons });
  }
  return matches;
};
