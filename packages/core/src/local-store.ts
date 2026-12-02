import { readFile } from "node:fs/promises";
import type { PromiseRecord, PromiseStore } from "./index.js";

/** Default location of the provisional promise file, relative to the cwd. */
export const DEFAULT_PROMISES_PATH = ".divina/promises.json";

const SEVERITIES = ["block", "review", "info"];
const ANCHOR_LISTS = ["files", "symbols", "keys", "literals"] as const;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isPrimitiveMap(v: unknown, prim: (x: unknown) => boolean): boolean {
  return isObj(v) && Object.values(v).every(prim);
}

/**
 * Validate an unknown value as a {@link PromiseRecord}.
 * @param where Label used in error messages, e.g. "promises.json[2]".
 * @throws Error with a message naming the record and the offending field.
 */
export function validatePromiseRecord(raw: unknown, where = "record"): PromiseRecord {
  if (!isObj(raw)) throw new Error(`${where}: expected an object, got ${Array.isArray(raw) ? "array" : typeof raw}`);
  const label = typeof raw.id === "string" && raw.id ? `${where} (id "${raw.id}")` : where;
  const bad = (msg: string): never => {
    throw new Error(`${label}: ${msg}`);
  };
  for (const k of ["id", "promise", "source"] as const) {
    if (typeof raw[k] !== "string" || raw[k] === "") bad(`"${k}" must be a non-empty string`);
  }
  if (typeof raw.severity !== "string" || !SEVERITIES.includes(raw.severity))
    bad(`"severity" must be one of ${SEVERITIES.join(", ")}`);
  if (raw.owner !== undefined && typeof raw.owner !== "string") bad(`"owner" must be a string`);
  if (raw.enforce !== undefined && typeof raw.enforce !== "boolean") bad(`"enforce" must be a boolean`);
  if (raw.value !== undefined &&
    !isPrimitiveMap(raw.value, (x) => ["string", "number", "boolean"].includes(typeof x)))
    bad(`"value" must be an object of string/number/boolean values`);
  if (raw.scope !== undefined && !isPrimitiveMap(raw.scope, (x) => typeof x === "string"))
    bad(`"scope" must be an object of string values`);
  if (raw.anchors !== undefined) {
    if (!isObj(raw.anchors)) bad(`"anchors" must be an object`);
    const a = raw.anchors as Record<string, unknown>;
    for (const k of ANCHOR_LISTS) {
      const v = a[k];
      if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === "string")))
        bad(`"anchors.${k}" must be an array of strings`);
    }
    if (a.confirmed !== undefined && typeof a.confirmed !== "boolean") bad(`"anchors.confirmed" must be a boolean`);
  }
  return raw as unknown as PromiseRecord;
}

/**
 * PROVISIONAL promise store backed by a JSON array of PromiseRecord.
 *
 * This exists only until the PROMISES.md parser exists. It implements the
 * frozen {@link PromiseStore} interface so it can be swapped for the real
 * store without touching callers (mcp, cli, action). Do not build features
 * on the JSON shape. The file is read on every call, so edits are picked up.
 */
export class LocalStore implements PromiseStore {
  constructor(private readonly path: string = DEFAULT_PROMISES_PATH) {}

  async list(): Promise<PromiseRecord[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (e) {
      throw new Error(`Cannot read promises file "${this.path}": ${(e as Error).message}`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new Error(`Invalid JSON in promises file "${this.path}": ${(e as Error).message}`);
    }
    if (!Array.isArray(data)) throw new Error(`Promises file "${this.path}" must contain a JSON array of promises`);
    const seen = new Set<string>();
    return data.map((r, i) => {
      const rec = validatePromiseRecord(r, `${this.path}[${i}]`);
      if (seen.has(rec.id)) throw new Error(`${this.path}[${i}]: duplicate promise id "${rec.id}"`);
      seen.add(rec.id);
      return rec;
    });
  }

  async get(id: string): Promise<PromiseRecord | undefined> {
    return (await this.list()).find((p) => p.id === id);
  }
}

/** Create the provisional {@link LocalStore}; `path` defaults to `.divina/promises.json`. */
export function createLocalStore(path?: string): PromiseStore {
  return new LocalStore(path);
}
