import { type NextRequest } from "next/server"

import { loadReport } from "@/lib/report-data"
import { config, getSession } from "@/lib/server-session"
import { isSection, toCsv, toMarkdown } from "@/lib/reports"

export const dynamic = "force-dynamic"

/** GET /reports/export?format=csv&section=promises|findings|exceptions, or ?format=md for the whole report. */
export async function GET(request: NextRequest) {
  const cfg = config()
  if (cfg.ok && cfg.config.mode === "server" && !(await getSession(cfg.config))) {
    return new Response("Sign in to export the report.", { status: 401, headers: { "cache-control": "no-store" } })
  }
  const format = request.nextUrl.searchParams.get("format") ?? "csv"
  const section = request.nextUrl.searchParams.get("section") ?? "promises"
  if (format !== "csv" && format !== "md") return new Response("format must be csv or md", { status: 400 })
  if (format === "csv" && !isSection(section)) return new Response("section must be promises, findings or exceptions", { status: 400 })
  const r = await loadReport()
  if (r.state === "error") return new Response(`${r.problem.title}: ${r.problem.detail}`, { status: 502, headers: { "cache-control": "no-store" } })
  if (format === "csv" && ((section === "findings" && r.data.findings === null) || (section === "exceptions" && r.data.exceptions === null))) {
    return new Response("This report section is unavailable. Open the report for details.", { status: 503, headers: { "cache-control": "no-store" } })
  }
  const day = r.data.generatedAt.slice(0, 10)
  const body = format === "md" ? toMarkdown(r.data) : toCsv(r.data, section as "promises")
  const name = format === "md" ? `divina-report-${day}.md` : `divina-${section}-${day}.csv`
  return new Response(body, {
    headers: {
      "content-type": format === "md" ? "text/markdown; charset=utf-8" : "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  })
}
