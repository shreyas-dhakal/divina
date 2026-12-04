import { ApiError, type HostedPromise } from "./api"
import { loadPromises, promisesPath } from "./promises"
import { requireClient, config } from "./server-session"
import type { PromiseParseError } from "@getdivina/spec"
import { redirect } from "next/navigation"

export interface Problem {
  title: string
  detail: string
  /** Stable server code, when the problem came from the API. */
  code?: string
  status?: number
}

export type Catalogue =
  | { state: "ok"; mode: "server" | "local"; label: string; promises: HostedPromise[]; parseErrors: PromiseParseError[] }
  | { state: "error"; label: string; problem: Problem; parseErrors: PromiseParseError[] }

export function problemFrom(e: unknown, title: string): Problem {
  if (e instanceof ApiError) {
    return { title: e.status === 403 ? "Not allowed" : title, detail: e.detail, code: e.code, status: e.status || undefined }
  }
  return { title, detail: (e as Error).message }
}

/** Where the data comes from: the server (needs a session) or the local PROMISES.md. */
export async function loadCatalogue(): Promise<Catalogue> {
  const cfg = config()
  if (!cfg.ok) {
    return { state: "error", label: "configuration", parseErrors: [], problem: { title: "Configuration problem", detail: cfg.problems.join("; ") } }
  }
  if (cfg.config.mode === "local") {
    const file = promisesPath()
    const r = loadPromises(file)
    if (!r.ok) return { state: "error", label: file, problem: { title: "Cannot show promises", detail: r.reason }, parseErrors: r.errors }
    return { state: "ok", mode: "local", label: file, promises: r.promises, parseErrors: r.errors }
  }
  const { client } = await requireClient(cfg.config)
  const label = `${cfg.config.org} / ${cfg.config.project}`
  try {
    return { state: "ok", mode: "server", label, promises: await client.listPromises(), parseErrors: [] }
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    return { state: "error", label, parseErrors: [], problem: problemFrom(e, "Cannot load promises") }
  }
}

export type Detail =
  | { state: "ok"; mode: "server" | "local"; promise: HostedPromise }
  | { state: "not-found" }
  | { state: "error"; problem: Problem; parseErrors: PromiseParseError[]; label: string }

export async function loadDetail(id: string): Promise<Detail> {
  const cfg = config()
  if (!cfg.ok) {
    return { state: "error", label: "configuration", parseErrors: [], problem: { title: "Configuration problem", detail: cfg.problems.join("; ") } }
  }
  if (cfg.config.mode === "local") {
    const file = promisesPath()
    const r = loadPromises(file)
    if (!r.ok) return { state: "error", label: file, problem: { title: "Cannot show promise", detail: r.reason }, parseErrors: r.errors }
    const p = r.promises.find((x) => x.id === id)
    return p ? { state: "ok", mode: "local", promise: p } : { state: "not-found" }
  }
  const { client } = await requireClient(cfg.config)
  try {
    return { state: "ok", mode: "server", promise: await client.getPromise(id) }
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    if (e instanceof ApiError && e.status === 404) return { state: "not-found" }
    return { state: "error", label: id, parseErrors: [], problem: problemFrom(e, "Cannot load promise") }
  }
}
