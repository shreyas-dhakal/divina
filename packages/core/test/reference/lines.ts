// Reference copy of packages/core/src/lines.ts at 6412ba6 (before the super-linear fixes). Used only as a differential oracle; do not edit.
import type { DiffFile } from "../../src/index.js";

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

interface CommentStyle {
  /** Line-comment markers, e.g. "//" or "#". */
  line: string[];
  /** `/* ... *\/` blocks. */
  block: boolean;
  /** `<!-- ... -->` comments. */
  html: boolean;
}

const C_LIKE = new Set(["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "java", "kt", "kts", "scala", "go", "rs", "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "swift", "dart", "groovy", "gradle", "proto", "sol", "scss", "less"]);
const HASH = new Set(["py", "pyi", "rb", "sh", "bash", "zsh", "fish", "yml", "yaml", "toml", "conf", "cfg", "ini", "env", "properties", "pl", "pm", "r", "ps1", "tf", "tfvars", "hcl", "mk", "cmake", "nim", "ex", "exs", "jl", "coffee", "gitignore", "dockerignore"]);
const HASH_NAME = /^(?:(?:gnu)?makefile|dockerfile|\.env(?:\..*)?|\.gitignore|\.dockerignore)$/i;
const SEMI = new Set(["ini", "cfg", "lisp", "clj", "cljs", "el", "scm", "asm"]);
const DASH = new Set(["sql", "lua", "hs", "elm"]);
const HTML = new Set(["html", "htm", "xhtml", "xml", "svg", "vue", "md", "markdown"]);

/** Comment syntax of a file by name; undefined (nothing is a comment) for unknown types. */
function commentStyle(path: string): CommentStyle | undefined {
  const ext = extension(path);
  const name = baseName(path);
  const line: string[] = [];
  let block = false;
  let html = false;
  if (C_LIKE.has(ext)) {
    line.push("//");
    block = true;
  } else if (ext === "php") {
    line.push("//", "#");
    block = true;
  } else if (ext === "css") block = true;
  if (HASH.has(ext) || HASH_NAME.test(name)) line.push("#");
  if (SEMI.has(ext)) line.push(";");
  if (DASH.has(ext)) line.push("--");
  if (HTML.has(ext)) html = true;
  return line.length || block || html ? { line, block, html } : undefined;
}

/** Comments that act on tools (shebangs, lint/compiler pragmas, source maps) are code, not prose. */
const DIRECTIVE = /^(?:#!|\/\/\s*(?:go:|@ts-|eslint|prettier-ignore|\+build|nolint|istanbul|c8\b)|\/\/[#@]|#\s*(?:-\*-|type:|noqa|pylint|pragma|frozen_string_literal|rubocop|shellcheck|nosec)|\/\*[#@]|<!--\s*(?:#|\[if))/i;

/**
 * Which lines are *entirely* a comment. Conservative: a line with any code on
 * it (including a trailing comment, or a comment marker inside a string) is
 * never flagged. `track` follows `/* ... *\/` blocks across consecutive lines
 * and must only be set when `lines` are consecutive in the file (one side of
 * one change block).
 */
function commentFlags(path: string, lines: string[], track: boolean): boolean[] {
  const style = commentStyle(path);
  if (!style) return lines.map(() => false);
  let inBlock = false;
  return lines.map((raw) => {
    const t = raw.trim();
    if (t === "") return false;
    if (inBlock) {
      const end = t.indexOf("*/");
      if (end === -1) return true;
      inBlock = false;
      return end + 2 === t.length; // text after "*/" is code
    }
    if (DIRECTIVE.test(t)) return false;
    if (style.line.some((m) => t.startsWith(m))) return true;
    if (style.html && t.startsWith("<!--")) {
      const end = t.indexOf("-->");
      return end === -1 || end + 3 === t.length;
    }
    if (style.block) {
      if (t.startsWith("/*")) {
        const end = t.indexOf("*/", 2);
        if (end === -1) {
          inBlock = track;
          return true;
        }
        return end + 2 === t.length;
      }
      // Stray block-comment lines whose opener is outside the diff: only unambiguous forms,
      // because `* x` can also be a continued multiplication.
      if (t === "*" || t === "*/" || /^\* @\w/.test(t)) return true;
    }
    return false;
  });
}

/**
 * Drop removed/added pairs that are identical after {@link normalizeWhitespace}.
 * Pairing is in order and only inside one change block (a run of -/+ lines with
 * no unchanged context between), so a line that moved past other code, or two
 * lines that swapped places (a reorder), still count as changed.
 */
function cancelWhitespaceOnly(file: DiffFile, skipComments: boolean): ChangedLines {
  if (!file.hunks) {
    const keep = (lines: string[]) => {
      const flags = skipComments ? commentFlags(file.path, lines, false) : [];
      return lines.filter((_, i) => !flags[i]);
    };
    return { added: keep(file.added), removed: keep(file.removed), headings: [] };
  }
  const added: string[] = [];
  const removed: string[] = [];
  const headings: string[] = [];
  for (const hunk of file.hunks) {
    const before = added.length + removed.length;
    for (const block of hunk.blocks) {
      const addedFlags = skipComments ? commentFlags(file.path, block.added, true) : [];
      const removedFlags = skipComments ? commentFlags(file.path, block.removed, true) : [];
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
        paired.fill(false);
        used.fill(false);
      }
      block.removed.forEach((l, r) => {
        if (!paired[r] && !removedFlags[r]) removed.push(l);
      });
      block.added.forEach((l, j) => {
        if (!used[j] && !addedFlags[j]) added.push(l);
      });
    }
    if (hunk.heading && added.length + removed.length > before) headings.push(hunk.heading);
  }
  return { added, removed, headings };
}

export interface ChangedLines {
  added: string[];
  removed: string[];
  /** Headings of hunks that still have a changed line after filtering. */
  headings: string[];
}

/**
 * The lines of `file` that count as changed: whitespace-only removed/added
 * pairs are dropped and, unless `comments` is "include", so are lines that are
 * only a comment (see {@link commentFlags}).
 */
export function effectiveChangedLines(file: DiffFile, comments?: "include"): ChangedLines {
  return cancelWhitespaceOnly(file, comments !== "include");
}
