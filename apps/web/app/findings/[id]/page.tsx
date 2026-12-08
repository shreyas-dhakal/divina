import { ArrowLeft } from "lucide-react"
import Link from "next/link"
import { notFound } from "next/navigation"
import { randomUUID } from "node:crypto"

import { requestException } from "@/app/approvals/actions"
import { Notice } from "@/components/app/notice"
import { PageHeader } from "@/components/app/page-header"
import { ProblemCard } from "@/components/app/problem"
import { SeverityBadge } from "@/components/app/promise-bits"
import { ExceptionRequestForm, StateBadge } from "@/components/approvals/approval-bits"
import { FindingSeverityBadge, findingSubject, ImpactView, ReasonList } from "@/components/findings/finding-bits"
import { buttonVariants } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { createClient, type HostedPromise } from "@/lib/api"
import { apiClient, context, load } from "@/lib/review/server"
import { formatTime } from "@/lib/review/view"
import { cn } from "@/lib/utils"

export const dynamic = "force-dynamic"
export const metadata = { title: "Finding · Divina" }

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export default async function FindingDetail({
  params, searchParams,
}: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params
  const q = await searchParams
  if (!UUID.test(id)) notFound()
  const ctx = await context()
  if (ctx.state === "problem") return <ProblemCard problem={ctx.problem} />
  const result = await load("Cannot load this finding", () => apiClient(ctx.cfg, ctx.session).getFinding(id))
  if (result.state === "not-found") notFound()
  if (result.state === "problem") return <ProblemCard problem={result.problem} />
  const f = result.data

  // Linked promise text, best effort: a promise the token cannot read still shows its id.
  const catalogue = createClient({ baseUrl: ctx.cfg.serverUrl, org: ctx.cfg.org, project: ctx.cfg.project, token: ctx.session.bearer })
  const promises = new Map<string, HostedPromise | null>(
    await Promise.all(f.matches.slice(0, 25).map(async (m) => [m.promiseId, await catalogue.getPromise(m.promiseId).catch(() => null)] as const)),
  )
  const prUrl = f.prRef ? `https://github.com/${f.prRef.replace("#", "/pull/")}` : undefined

  return (
    <div className="max-w-3xl wrap-anywhere">
      <Link href="/findings" className={cn(buttonVariants({ variant: "ghost", size: "sm", className: "mb-3 -ml-2 text-muted-foreground" }))}>
        <ArrowLeft data-icon="inline-start" aria-hidden="true" /> All findings
      </Link>
      <PageHeader
        title={findingSubject(f)}
        description={f.verdict}
        actions={<FindingSeverityBadge severity={f.severity} />}
      />
      {q.requested && <Notice kind="ok">Exception requested. It is pending until a person with approval rights decides.</Notice>}
      {q.error && <Notice kind="error">{q.error}</Notice>}
      <div className="space-y-4">
        <Card>
          <CardHeader><CardTitle>Details</CardTitle></CardHeader>
          <CardContent>
            <dl className="grid grid-cols-[minmax(6rem,8rem)_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm wrap-anywhere">
              <dt className="text-muted-foreground">Reported</dt><dd>{formatTime(f.createdAt)} via {f.via}</dd>
              <dt className="text-muted-foreground">Repository</dt><dd>{f.repo ?? "-"}</dd>
              <dt className="text-muted-foreground">Ref</dt><dd className="font-mono text-xs">{f.ref ?? "-"}</dd>
              <dt className="text-muted-foreground">Commit</dt><dd className="font-mono text-xs break-all">{f.headSha ?? "-"}</dd>
              <dt className="text-muted-foreground">Reporter</dt><dd className="font-mono text-xs break-all">{f.reportedBy}</dd>
            </dl>
          </CardContent>
        </Card>
        <h2 className="pt-2">Linked promises and evidence</h2>
        {f.matches.length === 0 && <p className="text-sm text-muted-foreground">No promise was matched.</p>}
        {f.matches.map((m) => {
          const p = promises.get(m.promiseId)
          const currentRev = p?.meta?.rev
          const changed = currentRev !== undefined && currentRev !== m.promiseRev
          return (
            <Card key={m.promiseId}>
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center gap-2">
                  <Link href={`/promises/${encodeURIComponent(m.promiseId)}`} className="font-mono wrap-anywhere underline underline-offset-4">{m.promiseId}</Link>
                  <span className="text-xs font-normal text-muted-foreground">revision {m.promiseRev}</span>
                  {p && !changed && <SeverityBadge severity={p.severity} />}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {p && changed && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>Current promise (revision {currentRev})</span><SeverityBadge severity={p.severity} />
                  </div>
                )}
                {p && <p className="text-sm">{p.promise}</p>}
                <ReasonList reasons={m.reasons} />
              </CardContent>
            </Card>
          )
        })}
        <Card>
          <CardHeader><CardTitle>Impact</CardTitle></CardHeader>
          <CardContent><ImpactView impact={f.impact} /></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Approvals and exceptions</CardTitle></CardHeader>
          <CardContent className="space-y-3 text-sm">
            {f.approvalState.length === 0 ? (
              <p className="text-muted-foreground">No approval was requested for this finding.</p>
            ) : (
              <ul className="space-y-1">
                {f.approvalState.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center gap-2">
                    <StateBadge state={a.status} />
                    <Link href={`/approvals/${a.id}`} className="font-mono text-xs wrap-anywhere underline underline-offset-4">{a.id}</Link>
                  </li>
                ))}
              </ul>
            )}
            {f.matches.length > 0 && (
              <details className="border-t pt-3">
                <summary className="cursor-pointer font-medium text-primary hover:underline">Request an exception</summary>
                <div className="mt-4">
                  <ExceptionRequestForm
                    csrf={ctx.session.csrf} action={requestException} idempotencyKey={randomUUID()}
                    promiseIds={f.matches.map((m) => m.promiseId)} findingId={f.id} prUrl={prUrl} returnTo={`/findings/${f.id}`}
                  />
                </div>
              </details>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
