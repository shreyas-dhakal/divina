import { readFile } from "node:fs/promises";
import { parsePromisesMarkdown, validatePromiseRecord } from "@getdivina/spec";
import type { PromiseRecord, PromiseStore } from "./index.js";

export { validatePromiseRecord };

/** Default location of the promise file, relative to the cwd. */
export const DEFAULT_PROMISES_PATH = "PROMISES.md";

export interface PromisesFile {
  promises: PromiseRecord[];
  /** Every problem found, formatted `path:line: message` (markdown) or `path[i]: message` (JSON). */
  errors: string[];
}

/**
 * Read and validate a promise file, collecting every error instead of
 * stopping at the first. `.md` files are parsed as PROMISES.md; any other
 * extension is read as a JSON array of PromiseRecord (legacy, kept so older
 * setups keep working). Throws only if the file cannot be read.
 */
export async function readPromisesFile(path: string = DEFAULT_PROMISES_PATH): Promise<PromisesFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    throw new Error(`Cannot read promises file "${path}": ${(e as Error).message}`);
  }
  if (/\.(md|markdown)$/i.test(path)) {
    const { promises, errors } = parsePromisesMarkdown(text);
    return { promises, errors: errors.map((e) => `${path}:${e.line}: ${e.message}`) };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { promises: [], errors: [`${path}: invalid JSON: ${(e as Error).message}`] };
  }
  if (!Array.isArray(data)) return { promises: [], errors: [`${path}: must contain a JSON array of promises`] };
  const promises: PromiseRecord[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  data.forEach((raw, i) => {
    try {
      const rec = validatePromiseRecord(raw, `${path}[${i}]`);
      if (seen.has(rec.id)) errors.push(`${path}[${i}]: duplicate promise id "${rec.id}"`);
      else promises.push(rec);
      seen.add(rec.id);
    } catch (e) {
      errors.push((e as Error).message);
    }
  });
  return { promises, errors };
}

/**
 * Promise store backed by a local file (PROMISES.md by default). Implements the
 * frozen {@link PromiseStore} interface, so it can be swapped for the hosted
 * store without touching callers (mcp, cli, action). The file is read on every
 * call, so edits are picked up. Any error in the file makes the call throw with
 * all errors listed, so a typo never silently disables a promise.
 */
export class LocalStore implements PromiseStore {
  constructor(private readonly path: string = DEFAULT_PROMISES_PATH) {}

  async list(): Promise<PromiseRecord[]> {
    const { promises, errors } = await readPromisesFile(this.path);
    if (errors.length > 0) {
      throw new Error(`Invalid promises file:\n${errors.map((e) => `  ${e}`).join("\n")}`);
    }
    return promises;
  }

  async get(id: string): Promise<PromiseRecord | undefined> {
    return (await this.list()).find((p) => p.id === id);
  }
}

/** Create the local {@link LocalStore}; `path` defaults to `PROMISES.md`. */
export function createLocalStore(path?: string): PromiseStore {
  return new LocalStore(path);
}
