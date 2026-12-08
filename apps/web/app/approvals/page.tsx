import { ChevronRight } from "lucide-react"
import Link from "next/link"

import { Notice } from "@/components/app/notice"
import { PageHeader } from "@/components/app/page-header"
import { ProblemCard } from "@/components/app/problem"
import { ApprovalFilterBar, ExceptionStatus, KindBadge, StateBadge } from "@/components/approvals/approval-bits"
import { buttonVariants } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { context, humanClient, load } from "@/lib/review/server"
import { formatTime, isApprovalKind, isApprovalState, withParams } from "@/lib/review/view"
import { cn } from "@/lib/utils"

export const dynamic = "force-dynamic"
export const metadata = { title: "Approvals · Divina" }

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const q = await searchParams
  const ctx = await context()
  if (ctx.state === "problem") return <ProblemCard problem={ctx.problem} />
  const status = isApprovalState(q.status) ? q.status : undefined
  const kind = isApprovalKind(q.kind) ? q.kind : undefined
  const client = humanClient(ctx.cfg, ctx.session)
  const result = await load("Cannot load approvals", () => client.listApprovals({ status, kind, cursor: q.cursor && /^[0-9a-f-]{36}$/i.test(q.cursor) ? q.cursor : undefined }), { human: true })

  return (
    <>
      <PageHeader
        title="Approvals"
        description="Review requests for promise changes, exceptions and repository edits."
        actions={<Link href="/approvals/audit" className={cn(buttonVariants({ variant: "outline" }))}>Audit trail</Link>}
      />
      {q.error && <Notice kind="error">{q.error}</Notice>}
      <ApprovalFilterBar status={status} kind={kind} />
      {result.state === "problem" && <ProblemCard problem={result.problem} />}
      {result.state === "ok" && result.data.items.length === 0 && (
        <Card><CardContent className="text-muted-foreground">No approvals match, or none are routed to you.</CardContent></Card>
      )}
      {result.state === "ok" && result.data.items.length > 0 && (
        <>
          <Card className="py-0">
            <ul className="divide-y" aria-label="Approvals">
              {result.data.items.map((a) => (
                <li key={a.id}>
                  <Link href={`/approvals/${a.id}`} className="group flex items-center gap-4 px-4 py-3.5 transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 sm:px-5">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-mono font-medium wrap-anywhere">{a.promiseId}</span>
                        <StateBadge state={a.state} />
                        <KindBadge kind={a.kind} />
                        <ExceptionStatus approval={a} />
                      </div>
                      <p className="wrap-anywhere">{a.summary}</p>
                      <p className="text-xs text-muted-foreground wrap-anywhere">
                        Requested {formatTime(a.requestedAt)} · Routed to {a.routedRole}{a.requiredDecisions > 1 ? `, ${a.requiredDecisions} decisions needed` : ""}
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
              <Link href={withParams("/approvals", { status, kind: kind === "all" ? undefined : kind, cursor: result.data.nextCursor })} className={cn(buttonVariants({ variant: "outline", size: "sm" }))}>
                More approvals
              </Link>
            </div>
          )}
        </>
      )}
    </>
  )
}
