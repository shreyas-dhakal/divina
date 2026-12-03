import type { DiffFile } from "./index.js";

/** Indentation carries meaning in these files, so leading whitespace is never normalised. */
const INDENT_SENSITIVE_EXT = new Set(["yml", "yaml", "py", "pyi", "mk", "haml", "slim", "pug", "coffee", "nim"]);
const INDENT_SENSITIVE_NAME = /^(?:gnu)?makefile$/i;

function baseName(path: string): string {
  return path.replace(/\\/g, "/").split("/").pop() ?? path;
}

function extension(path: string): string {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function indentSensitive(path: string): boolean {
  return INDENT_SENSITIVE_EXT.has(extension(path)) || INDENT_SENSITIVE_NAME.test(baseName(path));
}

/**
 * Whitespace-normalise one line: collapse runs of whitespace and trim.
 * Conservative rules, so that a real change is never hidden:
 * - whitespace inside a quoted string ('...', "...", `...`) is kept verbatim,
 *   and an unterminated quote keeps the rest of the line verbatim;
 * - in indentation-sensitive files (YAML, Python, Makefile, ...) leading
 *   whitespace is kept verbatim too, so a tab/space or depth change differs.
 */
export function normalizeWhitespace(line: string, path = ""): string {
  const keepIndent = indentSensitive(path);
  const lead = keepIndent ? (/^[ \t]*/.exec(line)?.[0] ?? "") : "";
  const body = line.slice(lead.length);
  let out = "";
  let quote: string | undefined;
  let pendingSpace = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < body.length) out += body[++i]!;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && out.length > 0) out += " ";
    pendingSpace = false;
    out += ch;
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
  }
  // An unterminated quote swallows trailing whitespace as content; keep it as is.
  if (quote) return lead + out + (pendingSpace ? body.slice(body.search(/\s*$/)) : "");
  return lead + out;
}

/**
 * Drop removed/added pairs that are identical after {@link normalizeWhitespace}.
 * Pairing is in order and only inside one change block (a run of -/+ lines with
 * no unchanged context between), so a line that moved past other code, or two
 * lines that swapped places (a reorder), still count as changed.
 */
function cancelWhitespaceOnly(file: DiffFile): { added: string[]; removed: string[] } {
  if (!file.hunks) return { added: file.added, removed: file.removed };
  const added: string[] = [];
  const removed: string[] = [];
  for (const hunk of file.hunks) {
    for (const block of hunk.blocks) {
      const keys = block.added.map((l) => normalizeWhitespace(l, file.path));
      const used = new Array<boolean>(block.added.length).fill(false);
      const paired = new Array<boolean>(block.removed.length).fill(false);
      let from = 0;
      block.removed.forEach((line, r) => {
        const key = normalizeWhitespace(line, file.path);
        for (let j = from; j < keys.length; j++) {
          if (keys[j] === key) {
            used[j] = paired[r] = true;
            from = j + 1;
            return;
          }
        }
      });
      const leftAdded = new Set(keys.filter((_, j) => !used[j]));
      const reordered = block.removed.some((l, r) => !paired[r] && leftAdded.has(normalizeWhitespace(l, file.path)));
      // Leftover lines that still equal each other mean lines were reordered: cancel nothing.
      if (reordered) {
        removed.push(...block.removed);
        added.push(...block.added);
        continue;
      }
      block.removed.forEach((l, r) => {
        if (!paired[r]) removed.push(l);
      });
      block.added.forEach((l, j) => {
        if (!used[j]) added.push(l);
      });
    }
  }
  return { added, removed };
}

/** The lines of `file` that count as changed once whitespace-only pairs are removed. */
export function effectiveChangedLines(file: DiffFile): { added: string[]; removed: string[] } {
  return cancelWhitespaceOnly(file);
}
