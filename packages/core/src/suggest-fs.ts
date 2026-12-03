import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { tryCompileGlob } from "./glob.js";
import type { RepoReader } from "./suggest.js";

export interface FsRepoReaderOptions {
  /** Maximum bytes read per file. Defaults to 256 KiB. */
  maxFileBytes?: number;
}

interface IgnoreRule {
  base: string;
  ignored: boolean;
  directoryOnly: boolean;
  matches(path: string): boolean;
}

const excluded = new Set([".git", "node_modules", "dist"]);
const decoder = new TextDecoder("utf-8", { fatal: true });
const binaryControls = /[\x00-\x08\x0e-\x1f]/;
const unavailable = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"]);

/**
 * Same result as `raw.replace(/(?<!\\) +$/, "")` (drop trailing spaces unless escaped with a
 * backslash, which keeps one), without the regex: it is quadratic on a long run of spaces.
 */
function trimTrailingSpaces(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 32) end--;
  if (end === raw.length) return raw;
  return end > 0 && raw.charCodeAt(end - 1) === 92 ? raw.slice(0, end + 1) : raw.slice(0, end);
}

function ignoreRules(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = trimTrailingSpaces(raw);
    if (!line || line.startsWith("#") || line === "!") continue;
    const ignored = !line.startsWith("!");
    const pattern = ignored ? line : line.slice(1);
    const directoryOnly = pattern.endsWith("/");
    const glob = directoryOnly ? pattern.slice(0, -1) : pattern;
    if (!glob) continue;
    const unanchored = !glob.includes("/");
    // Git's trailing /** applies to descendants, including immediate children.
    const patternPath = glob.endsWith("/**") ? glob + "/*" : glob;
    const matcher = tryCompileGlob(patternPath.replace(/^\//, ""), {
      dot: true, nonegate: true, nobrace: true, noext: true, posix: true,
    });
    // A pattern that would make matching super-linear (see globProblem) is skipped, like a line git
    // could not parse: the file is then scanned, which only adds suggestions candidates.
    if (!matcher) continue;
    rules.push({
      base, ignored, directoryOnly,
      matches: (path) => matcher(unanchored ? path.slice(path.lastIndexOf("/") + 1) : path),
    });
  }
  return rules;
}

function readText(path: string, limit: number): string | undefined {
  try {
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.size > limit) return undefined;
      const data = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < data.length) {
        const bytesRead = readSync(file, data, offset, data.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      // Skip files that grew after stat, leaving the read bounded by the cap.
      if (offset > stat.size) return undefined;
      const text = decoder.decode(data.subarray(0, offset));
      return binaryControls.test(text) ? undefined : text;
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if (error instanceof TypeError || unavailable.has((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

/** Walk a local tree using its root and nested .gitignore files, without following symlinks. */
export function createFsRepoReader(root: string, options: FsRepoReaderOptions = {}): RepoReader {
  const rootPath = resolve(root);
  const limit = options.maxFileBytes ?? 256 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("maxFileBytes must be a non-negative integer");
  let index: { root: string; paths: Set<string> } | undefined;

  function scan(): { root: string; paths: Set<string> } {
    const canonicalRoot = realpathSync(rootPath);
    const paths = new Set<string>();
    function walk(dir: string, inherited: IgnoreRule[]): void {
      const rules = inherited.concat(ignoreRules(
        readText(join(canonicalRoot, dir, ".gitignore"), limit) ?? "", dir,
      ));
      for (const entry of readdirSync(join(canonicalRoot, dir), { withFileTypes: true })) {
        if (excluded.has(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
        const path = dir + entry.name;
        let ignored = false;
        for (const rule of rules) {
          if ((!rule.directoryOnly || entry.isDirectory()) && rule.matches(path.slice(rule.base.length))) {
            ignored = rule.ignored;
          }
        }
        if (ignored) continue;
        if (entry.isDirectory()) walk(path + "/", rules);
        else if (readText(join(canonicalRoot, path), limit) !== undefined) paths.add(path);
      }
    }
    walk("", []);
    return { root: canonicalRoot, paths };
  }

  return {
    listFiles() {
      index = scan();
      return [...index.paths].sort();
    },
    readFile(path) {
      const { root, paths } = (index ??= scan());
      if (!paths.has(path)) return undefined;
      const full = join(root, path);
      try {
        return realpathSync(full) === full ? readText(full, limit) : undefined;
      } catch (error) {
        if (unavailable.has((error as NodeJS.ErrnoException).code ?? "")) return undefined;
        throw error;
      }
    },
  };
}
