import path from "node:path"

import { redirect } from "next/navigation"

import { ApiError } from "./api"
import { problemFrom, type Problem } from "./catalogue"
import { loadPromises, promisesPath } from "./promises"
import { coverage, exceptionTargets, reportsApi, summariseFindings, type ExceptionRow, type ReportData } from "./reports"
import { config, requireClient } from "./server-session"

export type ReportResult = { state: "ok"; data: ReportData } | { state: "error"; problem: Problem }

/** Load everything the report shows. Findings and exceptions degrade to a note, promises do not. */
export async function loadReport(): Promise<ReportResult> {
  const cfg = config()
  const generatedAt = new Date().toISOString()
  if (!cfg.ok) return { state: "error", problem: { title: "Configuration problem", detail: cfg.problems.join("; ") } }
  if (cfg.config.mode === "local") {
    const r = loadPromises(promisesPath())
    if (!r.ok) return { state: "error", problem: { title: "Cannot build the report", detail: r.reason } }
    return {
      state: "ok",
      data: {
        generatedAt, label: path.basename(r.file), mode: "local", promises: r.promises, coverage: coverage(r.promises),
        findings: null, findingsTruncated: false, findingsSummary: null, exceptions: null, exceptionsChecked: 0,
        notes: ["Findings and exceptions live on the Divina server. The app is in local preview mode, so only promise coverage is shown."],
      },
    }
  }
  const { client } = await requireClient(cfg.config)
  const label = `${cfg.config.org} / ${cfg.config.project}`
  let promises
  try {
    promises = await client.listPromises()
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    return { state: "error", problem: problemFrom(e, "Cannot load promises") }
  }
  const api = reportsApi(client)
  const notes: string[] = []
  let findings: ReportData["findings"] = null
  let truncated = false
  let exceptions: ExceptionRow[] | null = null
  let checked = 0
  try {
    const r = await api.listFindings()
    findings = r.items
    truncated = r.truncated
    if (truncated) notes.push("The server has more findings than the 500 read here. Counts cover the first 500.")
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    notes.push(
      e instanceof ApiError && e.status === 403
        ? "Findings are hidden: the signed-in token lacks the findings:read scope."
        : `Findings could not be read: ${(e as Error).message}`,
    )
  }
  if (findings) {
    const targets = exceptionTargets(findings)
    const results = await Promise.allSettled(targets.map((t) => api.exceptionsFor(t.prRef, t.promiseIds)))
    exceptions = []
    let failed = 0
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        checked++
        exceptions!.push(...r.value.map((x) => ({ ...x, prRef: targets[i]!.prRef })))
      } else {
        if (r.reason instanceof ApiError && r.reason.unauthorised) redirect("/login?error=unauthorised")
        failed++
      }
    })
    if (failed) notes.push(`Exceptions could not be read for ${failed} of ${targets.length} pull requests.`)
    if (failed && !checked) exceptions = null
    if (targets.length === 0) notes.push("No findings with a pull request reference, so there are no exceptions to look up.")
  }
  return {
    state: "ok",
    data: {
      generatedAt, label, mode: "server", promises, coverage: coverage(promises), findings, findingsTruncated: truncated,
      findingsSummary: findings ? summariseFindings(findings) : null, exceptions, exceptionsChecked: checked, notes,
    },
  }
}
