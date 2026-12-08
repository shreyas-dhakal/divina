import Link from "next/link"

import { Notice } from "@/components/app/notice"
import { ProblemCard } from "@/components/app/problem"
import { ApprovalFilterBar, ExceptionStatus, KindBadge, StateBadge } from "@/components/approvals/approval-bits"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { context, humanClient, load } from "@/lib/review/server"
import { formatTime, isApprovalKind, isApprovalState, withParams } from "@/lib/review/view"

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
    <div className="max-w-5xl">
      <h1 className="mb-1 text-xl font-semibold">Approvals</h1>
      <p className="mb-4 text-sm text-muted-foreground">
        Promise changes, exceptions and repository edits waiting for a person. <Link href="/approvals/audit" className="underline underline-offset-4">Audit trail</Link>
      </p>
      {q.error && <Notice kind="error">{q.error}</Notice>}
      <>
          <ApprovalFilterBar status={status} kind={kind} />
          {result.state === "problem" && <ProblemCard problem={result.problem} />}
          {result.state === "ok" && result.data.items.length === 0 && (
            <Card><CardContent className="py-6 text-sm text-muted-foreground">No approvals match, or none are routed to you.</CardContent></Card>
          )}
          {result.state === "ok" && result.data.items.length > 0 && (
            <>
              <ul className="divide-y rounded-lg border" aria-label="Approvals">
                {result.data.items.map((a) => (
                  <li key={a.id}>
                    <Link href={`/approvals/${a.id}`} className="block space-y-1 p-3 hover:bg-accent">
                      <div className="flex flex-wrap items-center gap-2">
                        <StateBadge state={a.state} />
                        <KindBadge kind={a.kind} />
                        <span className="font-mono text-sm">{a.promiseId}</span>
                        <span className="text-xs text-muted-foreground">requested {formatTime(a.requestedAt)}</span>
                        <ExceptionStatus approval={a} />
                      </div>
                      <p className="text-sm">{a.summary}</p>
                      <p className="text-xs text-muted-foreground">Routed to {a.routedRole}{a.requiredDecisions > 1 ? `, ${a.requiredDecisions} decisions needed` : ""}</p>
                    </Link>
                  </li>
                ))}
              </ul>
              {result.data.nextCursor && (
                <Link href={withParams("/approvals", { status, kind: kind === "all" ? undefined : kind, cursor: result.data.nextCursor })} className="mt-3 inline-block text-sm underline underline-offset-4">
                  More
                </Link>
              )}
            </>
          )}
      </>
    </div>
  )
}
