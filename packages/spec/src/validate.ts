import { globProblem } from "./glob.js";
import { parseLiteralAnchor } from "./literal.js";
import type { PromiseRecord } from "./index.js";

const SEVERITIES = ["block", "review", "info"];
const ANCHOR_LISTS = ["files", "symbols", "keys", "literals", "ignore"] as const;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isPrimitiveMap(v: unknown, prim: (x: unknown) => boolean): boolean {
  return isObj(v) && Object.values(v).every(prim);
}

/**
 * Validate an unknown value as a {@link PromiseRecord}.
 * @param where Label used in error messages, e.g. "PROMISES.md[2]".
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
    for (const k of ["files", "ignore"] as const) {
      for (const glob of (a[k] as string[] | undefined) ?? []) {
        const problem = globProblem(glob);
        if (problem) bad(`"anchors.${k}": ${problem}`);
      }
    }
    for (const lit of (a.literals as string[] | undefined) ?? []) {
      try {
        parseLiteralAnchor(lit);
      } catch (e) {
        bad(`"anchors.literals": ${(e as Error).message}`);
      }
    }
    for (const k of ["comments", "headings"] as const) {
      if (a[k] !== undefined && a[k] !== "include") bad(`"anchors.${k}" must be "include"`);
    }
    if (a.confirmed !== undefined && typeof a.confirmed !== "boolean") bad(`"anchors.confirmed" must be a boolean`);
  }
  return raw as unknown as PromiseRecord;
}
