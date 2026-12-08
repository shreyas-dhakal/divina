import { ChevronRight } from "lucide-react"
import Link from "next/link"

import { PageHeader } from "@/components/app/page-header"
import { ProblemCard } from "@/components/app/problem"
import { FindingFilterBar, findingSubject, FindingSeverityBadge } from "@/components/findings/finding-bits"
import { buttonVariants } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { apiClient, context, load } from "@/lib/review/server"
import { findingFilters, formatTime, withParams } from "@/lib/review/view"
import { cn } from "@/lib/utils"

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
    <>
      <PageHeader
        title="Findings"
        description={`${ctx.cfg.org} / ${ctx.cfg.project}. Newest first. Reported by the Action, agents and the CLI.`}
      />
      <FindingFilterBar active={keep} />
      {result.state === "problem" && <ProblemCard problem={result.problem} />}
      {result.state === "ok" && result.data.items.length === 0 && (
        <Card><CardContent className="text-muted-foreground">No findings match these filters.</CardContent></Card>
      )}
      {result.state === "ok" && result.data.items.length > 0 && (
        <>
          <Card className="py-0">
            <ul className="divide-y" aria-label="Findings">
              {result.data.items.map((f) => (
                <li key={f.id}>
                  <Link href={`/findings/${f.id}`} className="group flex items-center gap-4 px-4 py-3.5 transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 sm:px-5">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-medium wrap-anywhere">{findingSubject(f)}</span>
                        <FindingSeverityBadge severity={f.severity} />
                        <span className="text-xs text-muted-foreground">{formatTime(f.createdAt)} · via {f.via}</span>
                      </div>
                      {f.verdict && <p className="wrap-anywhere">{f.verdict}</p>}
                      <p className="text-xs text-muted-foreground wrap-anywhere">
                        {f.matches.length === 0 ? "No promises matched" : `Promises: ${f.matches.map((m) => m.promiseId).join(", ")}`}
                        {f.approvalState.length > 0 && ` · approvals: ${f.approvalState.map((a) => a.status).join(", ")}`}
                      </p>
                    </div>
                    <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground" />
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
          {result.data.nextCursor && (
            <div className="mt-4">
              <Link href={withParams("/findings", { ...keep, cursor: result.data.nextCursor })} className={cn(buttonVariants({ variant: "outline", size: "sm" }))}>
                Older findings
              </Link>
            </div>
          )}
        </>
      )}
    </>
  )
}
