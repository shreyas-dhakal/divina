import Link from "next/link"

import { ProblemCard } from "@/components/app/problem"
import { FindingFilterBar, findingSubject, FindingSeverityBadge } from "@/components/findings/finding-bits"
import { Card, CardContent } from "@/components/ui/card"
import { apiClient, context, load } from "@/lib/review/server"
import { findingFilters, formatTime, withParams } from "@/lib/review/view"

export const dynamic = "force-dynamic"
export const metadata = { title: "Findings · Divina" }

type Search = Promise<Record<string, string | string[] | undefined>>

export default async function FindingsPage({ searchParams }: { searchParams: Search }) {
  const q = await searchParams
  const ctx = await context()
  if (ctx.state === "problem") return <ProblemCard problem={ctx.problem} />
  const filters = findingFilters(q)
  const result = await load("Cannot load findings", () => apiClient(ctx.cfg, ctx.session).listFindings(filters))
  const keep = { severity: filters.severity, repo: filters.repo, promise: filters.promise, pr_ref: filters.prRef }

  return (
    <div className="max-w-5xl">
      <h1 className="mb-1 text-xl font-semibold">Findings</h1>
      <p className="mb-4 text-sm text-muted-foreground">{ctx.cfg.org} / {ctx.cfg.project}. Newest first. Reported by the Action, agents and the CLI.</p>
      <FindingFilterBar active={keep} />
      {result.state === "problem" && <ProblemCard problem={result.problem} />}
      {result.state === "ok" && result.data.items.length === 0 && (
        <Card><CardContent className="py-6 text-sm text-muted-foreground">No findings match these filters.</CardContent></Card>
      )}
      {result.state === "ok" && result.data.items.length > 0 && (
        <>
          <ul className="divide-y rounded-lg border" aria-label="Findings">
            {result.data.items.map((f) => (
              <li key={f.id}>
                <Link href={`/findings/${f.id}`} className="block space-y-1 p-3 hover:bg-accent">
                  <div className="flex flex-wrap items-center gap-2">
                    <FindingSeverityBadge severity={f.severity} />
                    <span className="font-medium">{findingSubject(f)}</span>
                    <span className="text-xs text-muted-foreground">{formatTime(f.createdAt)} · via {f.via}</span>
                  </div>
                  {f.verdict && <p className="text-sm">{f.verdict}</p>}
                  <p className="text-xs text-muted-foreground">
                    {f.matches.length === 0 ? "No promises matched" : `Promises: ${f.matches.map((m) => m.promiseId).join(", ")}`}
                    {f.approvalState.length > 0 && ` · approvals: ${f.approvalState.map((a) => a.status).join(", ")}`}
                  </p>
                </Link>
              </li>
            ))}
          </ul>
          {result.data.nextCursor && (
            <Link href={withParams("/findings", { ...keep, cursor: result.data.nextCursor })} className="mt-3 inline-block text-sm underline underline-offset-4">
              Older findings
            </Link>
          )}
        </>
      )}
    </div>
  )
}
