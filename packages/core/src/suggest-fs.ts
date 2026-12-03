import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import picomatch from "picomatch";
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

function ignoreRules(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(?<!\\) +$/, "");
    if (!line || line.startsWith("#") || line === "!") continue;
    const ignored = !line.startsWith("!");
    const pattern = ignored ? line : line.slice(1);
    const directoryOnly = pattern.endsWith("/");
    const glob = directoryOnly ? pattern.slice(0, -1) : pattern;
    if (!glob) continue;
    const unanchored = !glob.includes("/");
    // Git's trailing /** applies to descendants, including immediate children.
    const patternPath = glob.endsWith("/**") ? glob + "/*" : glob;
    const matcher = picomatch(patternPath.replace(/^\//, ""), {
      dot: true, nonegate: true, nobrace: true, noext: true, posix: true,
    });
    rules.push({
      base, ignored, directoryOnly,
      matches: (path) => matcher(unanchored ? path.slice(path.lastIndexOf("/") + 1) : path),
    });
  }
  return rules;
}

async function readText(path: string, limit: number): Promise<string | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > limit) return undefined;
      const data = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      // Skip files that grew after stat, leaving the read bounded by the cap.
      if (offset > stat.size) return undefined;
      const text = decoder.decode(data.subarray(0, offset));
      return binaryControls.test(text) ? undefined : text;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof TypeError || ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"]
      .includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

/** Walk a local tree using its root and nested .gitignore files, without following symlinks. */
export function createFsRepoReader(root: string, options: FsRepoReaderOptions = {}): RepoReader {
  const rootPath = resolve(root);
  const limit = options.maxFileBytes ?? 256 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("maxFileBytes must be a non-negative integer");
  let index: Promise<{ root: string; paths: Set<string> }> | undefined;

  async function scan(): Promise<{ root: string; paths: Set<string> }> {
    const canonicalRoot = await realpath(rootPath);
    const paths = new Set<string>();
    async function walk(dir: string, inherited: IgnoreRule[]): Promise<void> {
      const rules = inherited.concat(ignoreRules(
        await readText(join(canonicalRoot, dir, ".gitignore"), limit) ?? "", dir,
      ));
      for (const entry of await readdir(join(canonicalRoot, dir), { withFileTypes: true })) {
        if (excluded.has(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
        const path = dir + entry.name;
        let ignored = false;
        for (const rule of rules) {
          if ((!rule.directoryOnly || entry.isDirectory()) && rule.matches(path.slice(rule.base.length))) {
            ignored = rule.ignored;
          }
        }
        if (ignored) continue;
        if (entry.isDirectory()) await walk(path + "/", rules);
        else if (await readText(join(canonicalRoot, path), limit) !== undefined) paths.add(path);
      }
    }
    await walk("", []);
    return { root: canonicalRoot, paths };
  }

  return {
    async listFiles() {
      index = scan();
      return [...(await index).paths].sort();
    },
    async readFile(path) {
      const { root, paths } = await (index ??= scan());
      if (!paths.has(path)) return undefined;
      const full = join(root, path);
      const canonical = await realpath(full).catch((error: NodeJS.ErrnoException) => {
        if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code ?? "")) return undefined;
        throw error;
      });
      if (canonical !== full) return undefined;
      return readText(full, limit);
    },
  };
}
