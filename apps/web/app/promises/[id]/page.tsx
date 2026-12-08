import Link from "next/link"
import { notFound } from "next/navigation"

import { PageHeader } from "@/components/app/page-header"
import { CodeStatusBadge, EnforceBadge, ErrorList, SeverityBadge } from "@/components/app/promise-bits"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { codeStatus, describeLiteral, literalSentence } from "@/lib/anchors"
import { ProblemCard } from "@/components/app/problem"
import { loadDetail } from "@/lib/catalogue"
import { formatKv } from "@/lib/promises"

export const dynamic = "force-dynamic"

export default async function PromiseDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const result = await loadDetail(decodeURIComponent(id))
  if (result.state === "error") {
    return (
      <ProblemCard problem={result.problem}>
        <ErrorList file={result.label} errors={result.parseErrors} />
      </ProblemCard>
    )
  }
  if (result.state === "not-found") notFound()
  const p = result.promise

  const a = p.anchors
  const lists: [string, string[] | undefined][] = [
    ["Files", a?.files],
    ["Symbols", a?.symbols],
    ["Keys", a?.keys],
    ["Ignore", a?.ignore],
  ]
  const literals = (a?.literals ?? []).map(describeLiteral)

  return (
    <div className="max-w-3xl space-y-6">
      <Link href="/promises" className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
        ← All promises
      </Link>
      <div className="space-y-3">
        <PageHeader title={p.id} description={p.promise} />
        <div className="-mt-5 flex flex-wrap gap-1.5">
          <SeverityBadge severity={p.severity} />
          <EnforceBadge enforce={p.enforce} />
          <CodeStatusBadge status={codeStatus(p)} />
        </div>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[8rem_1fr] gap-y-2.5 text-sm">
            <dt className="text-muted-foreground">Owner</dt>
            <dd>{p.owner ?? "-"}</dd>
            <dt className="text-muted-foreground">Source</dt>
            <dd>{p.source}</dd>
            <dt className="text-muted-foreground">Scope</dt>
            <dd className="font-mono text-xs">{formatKv(p.scope).join(", ") || "-"}</dd>
            <dt className="text-muted-foreground">Value</dt>
            <dd className="font-mono text-xs">{formatKv(p.value).join(", ") || "-"}</dd>
            {p.meta && (
              <>
                <dt className="text-muted-foreground">Revision</dt>
                <dd>
                  r{p.meta.rev}, updated <time dateTime={p.meta.updatedAt}>{p.meta.updatedAt}</time>
                </dd>
                <dt className="text-muted-foreground">Origin</dt>
                <dd>{p.meta.origin}</dd>
              </>
            )}
            <dt className="text-muted-foreground">Enforce</dt>
            <dd>{p.enforce ? "yes (fails CI until acknowledged)" : "no (flag only)"}</dd>
          </dl>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Anchors</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {!a || (literals.length === 0 && lists.every(([, v]) => !v?.length)) ? (
            <p className="text-muted-foreground">No anchors: this promise is not checked against code.</p>
          ) : (
            <>
              <p>
                Anchors confirmed by a human: <strong>{a.confirmed ? "yes" : "no"}</strong>
              </p>
              {lists.map(
                ([label, vals]) =>
                  vals &&
                  vals.length > 0 && (
                    <div key={label}>
                      <div className="text-muted-foreground">{label}</div>
                      <ul className="font-mono text-xs">
                        {vals.map((v) => (
                          <li key={v}>{v}</li>
                        ))}
                      </ul>
                    </div>
                  ),
              )}
              {literals.length > 0 && (
                <div>
                  <div className="text-muted-foreground">Literals</div>
                  <ul className="space-y-2">
                    {literals.map((l) => (
                      <li key={l.raw} data-testid="literal">
                        {l.error !== undefined ? (
                          <span className="text-destructive">
                            <code className="font-mono text-xs">{l.raw}</code>: {l.error}
                          </span>
                        ) : (
                          <>
                            <div>{literalSentence(l)}</div>
                            <div className="font-mono text-xs text-muted-foreground">
                              text: {l.text}
                              {l.near && l.near.length > 0 ? ` · near: ${l.near.join(", ")}` : ""}
                              {l.in ? ` · in: ${l.in}` : ""}
                            </div>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
