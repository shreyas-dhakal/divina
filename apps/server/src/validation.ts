import { isDeepStrictEqual } from "node:util";
import { parsePromisesMarkdown, validatePromiseRecord, type PromiseRecord, type Severity } from "@getdivina/spec";
import { anchorLists, renderSection } from "./markdown.js";
import { invalid } from "./problem.js";

export const ORG_SLUG = /^[a-z0-9][a-z0-9-]{0,127}$/;
export const PROJECT_SLUG = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const severities = ["block", "review", "info"];
const fields = ["id", "promise", "source", "severity", "owner", "enforce", "value", "scope", "anchors"] as const;

// The @getdivina/spec line regexes (`(.*?)\s*$`) are quadratic on a long whitespace run, which
// would block the event loop for every tenant. No legitimate promise has such a run.
const longWhitespace = /[^\S\r\n]{256}/;

export function rejectLongWhitespace(text: string): number | undefined {
  const found = longWhitespace.exec(text);
  return found ? text.slice(0, found.index).split("\n").length : undefined;
}

export function readRecord(input: unknown): PromiseRecord {
  let record: PromiseRecord;
  try {
    record = validatePromiseRecord(input, "body");
  } catch (error) {
    return invalid((error as Error).message);
  }
  if (!PROJECT_SLUG.test(record.id)) invalid("id must be a valid promise slug of at most 128 characters");
  for (const key of Object.keys(record)) {
    if (!(fields as readonly string[]).includes(key)) invalid(`Unknown promise field "${key}"`);
  }
  for (const key of Object.keys(record.anchors ?? {})) {
    if (!(anchorLists as readonly string[]).includes(key) && key !== "confirmed") invalid(`Unknown anchor field "${key}"`);
  }
  if (record.enforce && record.severity !== "block") invalid("enforce: true requires severity: block");
  for (const [key, value] of Object.entries(record.value ?? {})) {
    if (typeof value === "number" && !Number.isFinite(value)) invalid(`value.${key} must be finite`);
  }
  const markdown = renderSection(record);
  if (/[\u0000\uD800-\uDFFF]/u.test(markdown)) invalid("Promise fields cannot contain NUL or unpaired surrogates");
  if (rejectLongWhitespace(markdown)) invalid("Promise fields cannot contain 256 or more consecutive whitespace characters");
  const parsed = parsePromisesMarkdown(markdown);
  if (parsed.errors.length) invalid(`PROMISES.md export: ${parsed.errors[0]!.message}`);
  if (parsed.promises.length !== 1) invalid("A record must export to one PROMISES.md section");
  const roundTrip = parsed.promises[0]!;
  for (const field of fields) {
    if (!isDeepStrictEqual(record[field], roundTrip[field])) invalid(`${field} cannot round-trip through PROMISES.md v0`);
  }
  return record;
}

export interface Filters {
  owner?: string;
  severity?: Severity;
  updatedSince?: string;
}

export function listQuery(input: unknown): { filters: Filters; limit: number; after: string } {
  const query = input as Record<string, unknown>;
  for (const [name, value] of Object.entries(query)) {
    if (!["limit", "cursor", "owner", "severity", "updated_since"].includes(name)) invalid(`Unknown query parameter "${name}"`);
    if (typeof value !== "string") invalid(`${name} must be specified once`);
  }
  const { cursor, limit, owner, severity, updated_since } = query as Record<string, string | undefined>;
  if (limit !== undefined && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 500)) {
    invalid("limit must be an integer from 1 to 500");
  }
  if (owner !== undefined && /[\u0000\uD800-\uDFFF]/u.test(owner)) invalid("owner contains an invalid character");
  if (severity !== undefined && !severities.includes(severity)) invalid("severity must be block, review or info");
  if (updated_since !== undefined) {
    const iso = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:0\d|1[0-5]):[0-5]\d)$/;
    const match = iso.exec(updated_since);
    const date = match ? new Date(`${match[1]}T00:00:00Z`) : new Date(NaN);
    if (!match || match[1]!.startsWith("0000") || !Number.isFinite(date.getTime())
      || date.toISOString().slice(0, 10) !== match[1]) invalid("updated_since must be a valid RFC 3339 timestamp");
  }

  let after = "";
  if (cursor !== undefined) {
    if (!/^[A-Za-z0-9_-]{1,171}$/.test(cursor)) invalid("cursor is invalid");
    const bytes = Buffer.from(cursor, "base64url");
    after = bytes.toString("utf8");
    if (bytes.toString("base64url") !== cursor || !PROJECT_SLUG.test(after)) invalid("cursor is invalid");
  }
  return { filters: { owner, severity: severity as Severity | undefined, updatedSince: updated_since }, limit: Number(limit ?? 100), after };
}
