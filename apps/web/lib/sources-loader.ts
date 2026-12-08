import { redirect } from "next/navigation"

import { ApiError } from "./api"
import { problemFrom, type Problem } from "./catalogue"
import { config, requireClient } from "./server-session"
import {
  sourcesApi, type Candidate, type CandidateFilter, type ImportItem, type SourceItem, type Unconverted,
} from "./sources"

export type SourcesList =
  | { state: "ok"; items: SourceItem[]; csrf: string }
  | { state: "local" }
  | { state: "error"; problem: Problem }

export async function loadSources(): Promise<SourcesList> {
  const cfg = config()
  if (!cfg.ok) return { state: "error", problem: { title: "Configuration problem", detail: cfg.problems.join("; ") } }
  if (cfg.config.mode === "local") return { state: "local" }
  const { client, session } = await requireClient(cfg.config)
  try {
    return { state: "ok", items: await sourcesApi(client).listSources(), csrf: session.csrf }
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    return { state: "error", problem: sourcesProblem(e, "Cannot load sources") }
  }
}

/** Source review requires both operator scopes and access to the configured project. */
function sourcesProblem(e: unknown, title: string): Problem {
  const p = problemFrom(e, title)
  if (p.status === 403) p.detail += " Sources need a signed-in admin or editor session."
  return p
}

export type SourceDetail =
  | {
      state: "ok"; csrf: string; source: SourceItem; import: ImportItem | null; candidates: Candidate[]
      unconverted: Unconverted[]; candidatesProblem: Problem | null
    }
  | { state: "local" }
  | { state: "not-found" }
  | { state: "error"; problem: Problem }

export async function loadSource(id: string, filter: CandidateFilter): Promise<SourceDetail> {
  const cfg = config()
  if (!cfg.ok) return { state: "error", problem: { title: "Configuration problem", detail: cfg.problems.join("; ") } }
  if (cfg.config.mode === "local") return { state: "local" }
  const { client, session } = await requireClient(cfg.config)
  const api = sourcesApi(client)
  try {
    // The list carries each source's latest import; the single-source endpoint does not.
    const [one, all] = await Promise.all([api.getSource(id), api.listSources()])
    const source: SourceItem = { ...one, latestImport: all.find((s) => s.id === id)?.latestImport ?? null }
    const imp = source.latestImport ? await api.getImport(source.latestImport.id) : null
    let candidates: Candidate[] = []
    let unconverted: Unconverted[] = []
    let candidatesProblem: Problem | null = null
    try {
      const r = await api.listCandidates(id, filter)
      candidates = r.items
      unconverted = r.unconverted
    } catch (e) {
      if (e instanceof ApiError && e.unauthorised) throw e
      candidatesProblem = sourcesProblem(e, "Cannot load extracted clauses")
    }
    return { state: "ok", csrf: session.csrf, source, import: imp, candidates, unconverted, candidatesProblem }
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    if (e instanceof ApiError && e.status === 404) return { state: "not-found" }
    return { state: "error", problem: sourcesProblem(e, "Cannot load the source") }
  }
}
