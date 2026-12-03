import type { Diff, DiffChangeBlock, DiffFile, DiffHunk, ParseUnifiedDiff } from "./index.js";

/**
 * Same result as `p.replace(/\t.*$/, "")`, in one pass. The regex is quadratic on a path with many
 * tabs followed by a character `.` refuses (`\r`, U+2028, U+2029): every tab rescans to that
 * character. The match starts at the first tab after the last such character, if any.
 */
function stripTabSuffix(p: string): string {
  const lastBreak = Math.max(p.lastIndexOf("\r"), p.lastIndexOf(" "), p.lastIndexOf(" "));
  const tab = p.indexOf("\t", lastBreak + 1);
  return tab === -1 ? p : p.slice(0, tab);
}

/** Unquote a git path ("a/\"x\"" style C-quoting) and strip the a/ b/ prefix. */
function cleanPath(raw: string, strip: boolean): string | undefined {
  let p = raw.trim();
  if (p === "/dev/null") return undefined;
  p = stripTabSuffix(p);
  if (p.startsWith('"') && p.endsWith('"')) {
    const bytes: number[] = [];
    const inner = p.slice(1, -1);
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i]!;
      if (c === "\\") {
        const n = inner[i + 1]!;
        if (/[0-7]/.test(n)) {
          bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
        } else {
          bytes.push(({ n: 10, t: 9, r: 13, '"': 34, "\\": 92 } as Record<string, number>)[n] ?? n.charCodeAt(0));
          i += 1;
        }
      } else bytes.push(...Buffer.from(c));
    }
    p = Buffer.from(bytes).toString("utf8");
  }
  return strip ? p.replace(/^[ab]\//, "") : p;
}

function pathsFromGitHeader(rest: string): string | undefined {
  // "a/x b/x" or quoted forms. Ambiguous with spaces; the --- / +++ / rename lines win when present.
  const q = rest.match(/^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|.+)$/);
  if (q && !rest.includes(" b/") ) return cleanPath(q[2]!, true);
  const i = rest.lastIndexOf(" b/");
  if (i !== -1) return cleanPath(rest.slice(i + 1), true);
  return q ? cleanPath(q[2]!, true) : undefined;
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: (.*))?/;

function newBlock(hunk: DiffHunk): DiffChangeBlock {
  const block: DiffChangeBlock = { removed: [], added: [] };
  hunk.blocks.push(block);
  return block;
}

/**
 * Parse `git diff` / unified diff output into a {@link Diff}. Handles
 * renames (reports the new path), new and deleted files, binary files and
 * mode-only changes (listed with no lines), and multiple hunks. Hunk line
 * counts are honoured, so content lines that look like `--- x` / `+++ x`
 * are treated as content.
 */
export const parseUnifiedDiff: ParseUnifiedDiff = (patch: string): Diff => {
  const lines = patch.split("\n");
  const files: DiffFile[] = [];
  let cur: DiffFile | undefined;
  let headerPath: string | undefined;
  let hasPlusPath = false;
  let i = 0;

  const start = (path: string | undefined) => {
    cur = { path: path ?? "", added: [], removed: [] };
    files.push(cur);
    hasPlusPath = false;
  };

  while (i < lines.length) {
    const line = lines[i]!.replace(/\r$/, "");
    if (line.startsWith("diff --git ")) {
      headerPath = pathsFromGitHeader(line.slice("diff --git ".length));
      start(headerPath);
      i++;
      continue;
    }
    if (!cur) {
      // Plain unified diff without a "diff --git" header.
      if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) start(undefined);
      else {
        i++;
        continue;
      }
    }
    const f = cur!;
    if (line.startsWith("rename to ")) f.path = cleanPath(line.slice(10), false) ?? f.path;
    else if (line.startsWith("--- ")) {
      const old = cleanPath(line.slice(4), true);
      // Deleted file: +++ is /dev/null, so keep the old path.
      if (old && !hasPlusPath) f.path = old;
    } else if (line.startsWith("+++ ")) {
      const nw = cleanPath(line.slice(4), true);
      if (nw) {
        f.path = nw;
        hasPlusPath = true;
      }
    } else {
      const m = line.match(HUNK);
      if (m) {
        let rem = m[1] === undefined ? 1 : Number(m[1]);
        let add = m[2] === undefined ? 1 : Number(m[2]);
        i++;
        const hunk: DiffHunk = { blocks: [] };
        const heading = m[3]?.trim();
        if (heading) {
          hunk.heading = heading;
          (f.hunkHeadings ??= []).push(heading);
        }
        let block: DiffChangeBlock | undefined;
        (f.hunks ??= []).push(hunk);
        while (i < lines.length && (rem > 0 || add > 0)) {
          const l = lines[i]!.replace(/\r$/, "");
          if (l.startsWith("\\")) {
            i++;
            continue;
          }
          const c = l[0];
          if (c === "+") {
            f.added.push(l.slice(1));
            (block ??= newBlock(hunk)).added.push(l.slice(1));
            add--;
          } else if (c === "-") {
            f.removed.push(l.slice(1));
            (block ??= newBlock(hunk)).removed.push(l.slice(1));
            rem--;
          } else if (c === " " || l === "") {
            block = undefined;
            rem--;
            add--;
          } else break;
          i++;
        }
        continue;
      }
    }
    i++;
  }
  return { files: files.filter((f) => f.path !== "") };
};
