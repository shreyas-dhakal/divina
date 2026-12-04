import { globProblem, parseLiteralAnchor } from "@getdivina/spec";
import { compileGlob } from "./glob.js";
import { containsWord, detect } from "./detect.js";
import type { DiffFile, PromiseRecord } from "./index.js";

export interface RepoReader {
  /** Repository-relative paths with forward slashes. */
  listFiles(): readonly string[];
  /** Text content, or undefined if the path is unavailable or excluded. */
  readFile(path: string): string | undefined;
}

export interface SuggestAnchorsOptions {
  /** Maximum new anchors per list. Defaults to 10. */
  maxSuggestions?: number;
  /**
   * When set, a literal matching more than this many unrelated lines is still
   * suggested, with a warning. When unset (the default), a literal that matches
   * any line unrelated to the promise is withheld, with a warning saying why:
   * the broad `near` words collide with other identifiers (`refundIconWidth`).
   */
  maxUnrelatedLiteralMatches?: number;
}

export interface AnchorEvidence {
  anchor: string;
  path: string;
  /** One-based line number in path. */
  line: number;
  why: string;
}

export interface AnchorSuggestion {
  files: string[];
  symbols: string[];
  keys: string[];
  literals: string[];
  ignore: string[];
  evidence: AnchorEvidence[];
  warnings: string[];
}

const anchorLists = ["files", "symbols", "keys", "literals", "ignore"] as const;
type AnchorList = (typeof anchorLists)[number];

interface Candidate {
  score: number;
  evidence: AnchorEvidence;
  paths: Set<string>;
}

const stopWords = new Set([
  "about", "after", "available", "before", "customer", "customers", "does", "each",
  "from", "have", "must", "only", "promise", "shall", "should", "that", "their",
  "them", "these", "they", "this", "those", "until", "when", "will", "with", "within",
]);

function words(text: string): string[] {
  return (text.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase().match(/[a-z0-9]+/g) ?? []);
}

function variants(key: string): string[] {
  const parts = words(key);
  const snake = parts.join("_");
  const pascal = parts.map((part) => part[0]!.toUpperCase() + part.slice(1)).join("");
  const camel = (parts[0] ?? "") + pascal.slice(parts[0]?.length ?? 0);
  return [...new Set([key, snake, camel, pascal, snake.toUpperCase()])]
    .filter((name) => /[A-Za-z]/.test(name) && !/[\r\n]/.test(name));
}

function globPath(path: string): string {
  return path.replace(/[\\*?()[\]{}!+@]/g, "\\$&");
}

function literalToken(text: string): string | undefined {
  if (!text.trim() || /[`\r\n]/.test(text)) return undefined;
  return /[\s,]/.test(text) ? '`' + text + '`' : text;
}

const ignoreGlobs = [
  ...["test", "tests", "__tests__", "specs", "fixture", "fixtures", "__fixtures__"]
    .map((dir) => `**/${dir}/**`),
  "**/*.test.*", "**/*.spec.*", "**/test_*", "**/*_test.*",
].map((glob) => ({ glob, matches: compileGlob(glob, { dot: true }) }));

function isConfigKey(path: string, line: string, name: string): boolean {
  if (/\.(?:jsonc?|ya?ml|toml|ini|properties|conf)$/i.test(path) || /(?:^|\/)\.env(?:\.|$)/.test(path)) {
    return true;
  }
  return ['"', "'", "`"].some((quote) => line.includes(quote + name + quote));
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Find repository-backed anchors for human review. Existing entries are retained in place. */
export function suggestAnchors(
  promise: PromiseRecord, repo: RepoReader, options: SuggestAnchorsOptions = {},
): AnchorSuggestion {
  const max = options.maxSuggestions ?? 10;
  const warningThreshold = options.maxUnrelatedLiteralMatches ?? 0;
  const withholdUnrelated = options.maxUnrelatedLiteralMatches === undefined;
  if (!Number.isSafeInteger(max) || max < 0) throw new RangeError("maxSuggestions must be a non-negative integer");
  if (!Number.isSafeInteger(warningThreshold) || warningThreshold < 0) {
    throw new RangeError("maxUnrelatedLiteralMatches must be a non-negative integer");
  }
  const candidates = Object.fromEntries(anchorLists.map((list) => [list, new Map<string, Candidate>()])) as
    Record<AnchorList, Map<string, Candidate>>;
  const result: AnchorSuggestion = { files: [], symbols: [], keys: [], literals: [], ignore: [], evidence: [], warnings: [] };
  const ignored = (promise.anchors?.ignore ?? []).filter(Boolean).map((glob) => compileGlob(glob, { dot: true }));
  const context = new Set(words([promise.promise, ...Object.entries(promise.scope ?? {}).flat()].join(" "))
    .filter((word) => /^[a-z]{4,}$/.test(word) && !stopWords.has(word)));
  const values = Object.entries(promise.value ?? {}).sort(([a], [b]) => compareText(a, b))
    .map(([key, value]) => {
      const keyWords = words(key).filter((word) => /^[a-z]{3,}$/.test(word) && !stopWords.has(word));
      const sharedWords = keyWords.filter((word) => context.has(word));
      const text = String(value);
      return { names: variants(key), nearWords: [...new Set([...sharedWords, ...keyWords, ...context])], text, token: literalToken(text) };
    });
  const related = new Map<string, Map<string, Set<string>>>();
  const files: DiffFile[] = [];
  /** Per scanned path: its non-blank lines and which of them were evidence for a `files` anchor. */
  const fileLines = new Map<string, { text: { n: number; text: string }[]; evidence: Set<number> }>();

  function add(list: AnchorList, score: number, evidence: AnchorEvidence): void {
    // A path too long or too star-heavy to be a valid glob anchor cannot be suggested.
    if (list === "files" && globProblem(evidence.anchor)) return;
    if (list === "files") fileLines.get(evidence.path)?.evidence.add(evidence.line);
    const previous = candidates[list].get(evidence.anchor);
    const paths = previous?.paths ?? new Set<string>();
    paths.add(evidence.path);
    if (!previous || score > previous.score) candidates[list].set(evidence.anchor, { score, evidence, paths });
  }

  for (const path of [...new Set(repo.listFiles())].sort(compareText)) {
    if (ignored.some((matches) => matches(path))) continue;
    const content = repo.readFile(path);
    if (content === undefined) continue;
    const lines = content.split(/\r?\n/);
    files.push({ path, added: lines, removed: [] });
    const ignores = ignoreGlobs.filter(({ matches }) => matches(path));
    if (ignores.length > 0) {
      const line = lines.findIndex((text) => text.trim()) + 1 || 1;
      for (const { glob } of ignores) add("ignore", 0, { anchor: glob, path, line, why: "Test or fixture path" });
      continue;
    }
    fileLines.set(path, { text: lines.flatMap((text, i) => (text.trim() ? [{ n: i + 1, text }] : [])), evidence: new Set() });
    const file = globPath(path);
    const slash = path.lastIndexOf("/");
    let scope = literalToken(slash < 0 ? file : globPath(path.slice(0, slash)) + "/**");
    if (scope && globProblem(scope)) scope = undefined; // too long for a literal's `in` glob
    for (const [i, text] of lines.entries()) {
      if (!text.trim()) continue;
      const line = i + 1;
      const lower = text.toLowerCase();
      if (values.length === 0) {
        const matching = [...new Set(words(text))].filter((word) => context.has(word));
        if (matching.length >= 2) {
          add("files", matching.length, { anchor: file, path, line, why: `Promise or scope words: ${matching.join(", ")}` });
        }
      }
      for (const value of values) {
        const names = value.names.filter((name) => containsWord(text, name));
        if (names.length === 0) continue;
        const withValue = containsWord(text, value.text);
        const score = withValue ? 2 : 1;
        const why = withValue ? `Value key ${names[0]} and value ${value.text} on the same line` : `Value key ${names[0]}`;
        add("files", score, { anchor: file, path, line, why });
        for (const name of names) {
          add(isConfigKey(path, text, name) ? "keys" : "symbols", score, { anchor: name, path, line, why });
        }
        if (!withValue || !value.token || !scope) continue;
        const near = value.nearWords.filter((word) => lower.includes(word)).slice(0, 2);
        const anchor = value.token + (near.length ? ` near ${near.join("|")}` : "") + ` in ${scope}`;
        if (!candidates.literals.has(anchor)) {
          const parsed = parseLiteralAnchor(anchor);
          if (!parsed.in || !compileGlob(parsed.in, { dot: true })(path)) continue;
        }
        add("literals", score, { anchor, path, line, why });
        const byPath = related.get(value.text) ?? new Map<string, Set<string>>();
        const supportedLines = byPath.get(path) ?? new Set<string>();
        supportedLines.add(text);
        byPath.set(path, supportedLines);
        related.set(value.text, byPath);
      }
    }
  }

  // A whole-file anchor fires on any edit to the file, so only suggest one for a file that is
  // wholly about this promise. A neighbouring setting, a comment or an editor modeline would
  // flag the promise for changes that do not touch it; the key/symbol anchors are exact.
  const broadFiles = new Map<string, string>();
  for (const { evidence } of candidates.files.values()) {
    const info = fileLines.get(evidence.path);
    if (info && info.text.length > info.evidence.size) {
      const other = info.text.find(({ n }) => !info.evidence.has(n));
      broadFiles.set(evidence.anchor, `${evidence.path}:${other?.n ?? 0} ${other?.text.trim() ?? ""}`);
    }
  }

  for (const list of anchorLists) {
    const existing = [...new Set(promise.anchors?.[list] ?? [])];
    const existingSet = new Set(existing);
    const ranked = [...candidates[list].values()]
      .filter(({ evidence }) => list !== "files" || !broadFiles.has(evidence.anchor) || existingSet.has(evidence.anchor))
      .sort((a, b) =>
      b.score - a.score || b.paths.size - a.paths.size || compareText(a.evidence.anchor, b.evidence.anchor));
    const kept = new Set(existing);
    const additions = ranked.filter(({ evidence }) => !kept.has(evidence.anchor)).slice(0, max);
    result[list] = [...existing, ...additions.map(({ evidence }) => evidence.anchor)];
    // Loops, not push(...spread): a spread of a very large array overflows the call stack.
    for (const { evidence } of ranked) if (kept.has(evidence.anchor)) result.evidence.push(evidence);
    for (const { evidence } of additions) result.evidence.push(evidence);
  }

  for (const [anchor, example] of broadFiles) {
    if (!(promise.anchors?.files ?? []).includes(anchor)) {
      result.warnings.push(`Whole-file anchor "${anchor}" was not suggested: the file has lines unrelated to this promise (${example}), so any edit would flag it. Prefer its key or symbol anchors.`);
    }
  }

  const existingLiterals = new Set(promise.anchors?.literals);
  const literals = result.literals.filter((anchor) => !existingLiterals.has(anchor));
  const unrelated = new Map<string, number>();
  const example = new Map<string, string>();
  const matches = detect([{ ...promise, anchors: { literals, ignore: result.ignore } }], { files });
  const literalTexts = new Map(literals.map((anchor) => [anchor, parseLiteralAnchor(anchor).text]));
  for (const { reasons } of matches) {
    for (const { anchor, path, line } of reasons) {
      const text = literalTexts.get(anchor);
      if (text !== undefined && line !== undefined && related.get(text)?.get(path)?.has(line)) continue;
      unrelated.set(anchor, (unrelated.get(anchor) ?? 0) + 1);
      if (!example.has(anchor) && line !== undefined) example.set(anchor, `${path}: ${line.trim()}`);
    }
  }
  for (const [anchor, count] of unrelated) {
    if (count <= warningThreshold) continue;
    if (withholdUnrelated) {
      result.literals = result.literals.filter((item) => item !== anchor);
      result.evidence = result.evidence.filter((item) => item.anchor !== anchor);
      result.warnings.push(`Literal "${anchor}" was not suggested: it also matches ${count} unrelated line${count === 1 ? "" : "s"} (e.g. ${example.get(anchor)}). Prefer an exact key or symbol anchor.`);
    } else {
      result.warnings.push(`Literal "${anchor}" matches ${count} unrelated lines (limit ${warningThreshold}).`);
    }
  }
  return result;
}
