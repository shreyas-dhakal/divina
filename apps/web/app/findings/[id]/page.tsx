import Link from "next/link"
import { notFound } from "next/navigation"
import { randomUUID } from "node:crypto"

import { requestException } from "@/app/approvals/actions"
import { Notice } from "@/components/app/notice"
import { ProblemCard } from "@/components/app/problem"
import { SeverityBadge } from "@/components/app/promise-bits"
import { ExceptionRequestForm, StateBadge } from "@/components/approvals/approval-bits"
import { FindingSeverityBadge, findingSubject, ImpactView, ReasonList } from "@/components/findings/finding-bits"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { createClient, type HostedPromise } from "@/lib/api"
import { apiClient, context, load } from "@/lib/review/server"
import { formatTime } from "@/lib/review/view"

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
    <div className="max-w-3xl space-y-4">
      <Link href="/findings" className="text-sm text-muted-foreground underline-offset-4 hover:underline">← All findings</Link>
      {q.requested && <Notice kind="ok">Exception requested. It is pending until a person with approval rights decides.</Notice>}
      {q.error && <Notice kind="error">{q.error}</Notice>}
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <FindingSeverityBadge severity={f.severity} />
          <h1 className="text-xl font-semibold">{findingSubject(f)}</h1>
        </div>
        {f.verdict && <p className="mt-1">{f.verdict}</p>}
      </div>
      <Card>
        <CardHeader><CardTitle>Details</CardTitle></CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
            <dt className="text-muted-foreground">Reported</dt><dd>{formatTime(f.createdAt)} via {f.via}</dd>
            <dt className="text-muted-foreground">Repository</dt><dd>{f.repo ?? "-"}</dd>
            <dt className="text-muted-foreground">Ref</dt><dd className="font-mono text-xs">{f.ref ?? "-"}</dd>
            <dt className="text-muted-foreground">Commit</dt><dd className="font-mono text-xs break-all">{f.headSha ?? "-"}</dd>
            <dt className="text-muted-foreground">Reporter</dt><dd className="font-mono text-xs break-all">{f.reportedBy}</dd>
          </dl>
        </CardContent>
      </Card>
      <h2 className="text-lg font-semibold">Linked promises and evidence</h2>
      {f.matches.length === 0 && <p className="text-sm text-muted-foreground">No promise was matched.</p>}
      {f.matches.map((m) => {
        const p = promises.get(m.promiseId)
        const currentRev = p?.meta?.rev
        const changed = currentRev !== undefined && currentRev !== m.promiseRev
        return (
          <Card key={m.promiseId}>
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center gap-2">
                <Link href={`/promises/${encodeURIComponent(m.promiseId)}`} className="font-mono underline underline-offset-4">{m.promiseId}</Link>
                <span className="text-xs font-normal text-muted-foreground">revision {m.promiseRev}</span>
                {p && !changed && <SeverityBadge severity={p.severity} />}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {p && changed && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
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
                <li key={a.id} className="flex items-center gap-2">
                  <StateBadge state={a.status} />
                  <Link href={`/approvals/${a.id}`} className="font-mono text-xs underline underline-offset-4">{a.id}</Link>
                </li>
              ))}
            </ul>
          )}
          {f.matches.length > 0 && (
            <details>
              <summary className="cursor-pointer font-medium">Request an exception</summary>
              <div className="mt-3">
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
  )
}
