import Link from "next/link"
import { notFound } from "next/navigation"
import { randomUUID } from "node:crypto"

import { decide } from "@/app/approvals/actions"
import { Notice } from "@/components/app/notice"
import { ProblemCard } from "@/components/app/problem"
import { DecisionForm, DecisionList, ExceptionStatus, KindBadge, ProposedChange, StateBadge } from "@/components/approvals/approval-bits"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { context, humanClient, load } from "@/lib/review/server"
import { formatTime } from "@/lib/review/view"

export const dynamic = "force-dynamic"
export const metadata = { title: "Approval · Divina" }

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export default async function ApprovalDetail({
  params, searchParams,
}: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params
  const q = await searchParams
  if (!UUID.test(id)) notFound()
  const ctx = await context()
  if (ctx.state === "problem") return <ProblemCard problem={ctx.problem} />
  const client = await humanClient(ctx.cfg, ctx.session)
  if (!client) {
    return (
      <ProblemCard problem={{ title: "A human session is needed", detail: "Approvals are read and decided with a human session, not an API token." }}>
        <Link href="/approvals" className="text-sm underline underline-offset-4">Add one on the approvals page</Link>
      </ProblemCard>
    )
  }
  const result = await load("Cannot load this approval", () => client.getApproval(id), { human: true })
  if (result.state === "not-found") notFound()
  if (result.state === "problem") return <ProblemCard problem={result.problem} />
  const a = result.data

  return (
    <div className="max-w-3xl space-y-4">
      <Link href="/approvals" className="text-sm text-muted-foreground underline-offset-4 hover:underline">← All approvals</Link>
      {q.decided && <Notice kind="ok">Decision recorded.{a.state === "pending" ? " More decisions are still needed." : ""}</Notice>}
      {q.error && <Notice kind="error">{q.error}</Notice>}
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <StateBadge state={a.state} />
          <KindBadge kind={a.kind} />
          <ExceptionStatus approval={a} />
        </div>
        <h1 className="mt-2 text-xl font-semibold">
          <Link href={`/promises/${encodeURIComponent(a.promiseId)}`} className="font-mono underline underline-offset-4">{a.promiseId}</Link>
        </h1>
        <p className="mt-1 whitespace-pre-wrap">{a.summary}</p>
      </div>
      <Card>
        <CardHeader><CardTitle>Request</CardTitle></CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[9rem_1fr] gap-y-2 text-sm">
            <dt className="text-muted-foreground">Project</dt><dd>{a.project}</dd>
            <dt className="text-muted-foreground">Promise revision</dt><dd>{a.promiseRevision}</dd>
            <dt className="text-muted-foreground">Source citation</dt><dd>{a.sourceCitation}</dd>
            <dt className="text-muted-foreground">Pull request</dt>
            <dd className="break-all">{a.prUrl ? <a href={a.prUrl} rel="noreferrer noopener" className="underline underline-offset-4">{a.prUrl}</a> : "-"}</dd>
            <dt className="text-muted-foreground">Requested</dt><dd>{formatTime(a.requestedAt)}</dd>
            <dt className="text-muted-foreground">Request expires</dt><dd>{formatTime(a.expiresAt)}</dd>
            <dt className="text-muted-foreground">Routed to</dt><dd>{a.routedRole}, {a.requiredDecisions} decision{a.requiredDecisions === 1 ? "" : "s"} needed</dd>
            {a.impactCounts && (
              <>
                <dt className="text-muted-foreground">Accounts in scope</dt>
                <dd>
                  {String(a.impactCounts.inScope)} (contract terms {String(a.impactCounts.withContractTerms)}, commitments {String(a.impactCounts.withCommitments)})
                </dd>
              </>
            )}
            {a.exceptionExpiresAt && (<><dt className="text-muted-foreground">Exception expiry</dt><dd>{formatTime(a.exceptionExpiresAt)}</dd></>)}
          </dl>
        </CardContent>
      </Card>
      {(a.kind === "promise_change" || a.kind === "repo_edit") && (
        <Card>
          <CardHeader><CardTitle>{a.kind === "repo_edit" ? "Proposed repository edit" : "Proposed change"}</CardTitle></CardHeader>
          <CardContent><ProposedChange change={a.proposedChange} /></CardContent>
        </Card>
      )}
      <Card>
        <CardHeader><CardTitle>Decisions</CardTitle></CardHeader>
        <CardContent><DecisionList decisions={a.decisions ?? []} /></CardContent>
      </Card>
      {a.state === "pending" ? (
        <Card>
          <CardHeader><CardTitle>Decide</CardTitle></CardHeader>
          <CardContent>
            <DecisionForm approval={a} csrf={ctx.session.csrf} action={decide} idempotencyKey={randomUUID()} />
          </CardContent>
        </Card>
      ) : (
        <p className="text-sm text-muted-foreground">This approval is {a.state}, so it cannot be decided.</p>
      )}
    </div>
  )
}
