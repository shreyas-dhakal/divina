import { readFileSync } from "node:fs"
import path from "node:path"
import {
  parsePromisesMarkdown,
  type PromiseParseError,
  type PromiseRecord,
  type Severity,
} from "@getdivina/spec"

export type LoadResult =
  | { ok: true; file: string; promises: PromiseRecord[]; errors: PromiseParseError[] }
  | { ok: false; file: string; reason: string; errors: PromiseParseError[] }

/** The file to read: `DIVINA_PROMISES` if set, else the repo's example. */
export function promisesPath(env: Record<string, string | undefined> = process.env, cwd = process.cwd()): string {
  const configured = env.DIVINA_PROMISES?.trim()
  return path.resolve(cwd, configured || "../../examples/PROMISES.md")
}

/** Read and parse the PROMISES.md. Never throws: problems come back as `ok: false`. */
export function loadPromises(file = promisesPath()): LoadResult {
  let text: string
  try {
    text = readFileSync(/*turbopackIgnore: true*/ file, "utf8")
  } catch (e) {
    return { ok: false, file, reason: `Cannot read file: ${(e as Error).message}`, errors: [] }
  }
  const parsed = parsePromisesMarkdown(text)
  if (parsed.errors.length > 0 && parsed.promises.length === 0) {
    return { ok: false, file, reason: "The file has errors and no valid promises.", errors: parsed.errors }
  }
  return { ok: true, file, promises: parsed.promises, errors: parsed.errors }
}

export function filterPromises<T extends PromiseRecord>(
  promises: T[],
  opts: { severity?: string; q?: string },
): T[] {
  const q = opts.q?.trim().toLowerCase()
  return promises.filter((p) => {
    if (opts.severity && p.severity !== opts.severity) return false
    if (!q) return true
    const hay = [p.id, p.promise, p.source, p.owner ?? ""].join("\n").toLowerCase()
    return hay.includes(q)
  })
}

export function isSeverity(s: string | undefined): s is Severity {
  return s === "block" || s === "review" || s === "info"
}

export function formatKv(obj?: Record<string, string | number | boolean>): string[] {
  return Object.entries(obj ?? {}).map(([k, v]) => `${k} = ${v}`)
}
