import Link from "next/link"

import { ProblemCard } from "@/components/app/problem"
import { Stat } from "@/components/reports/stat"
import { Badge } from "@/components/ui/badge"
import { buttonVariants } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { loadReport } from "@/lib/report-data"
import { isOpenFinding } from "@/lib/reports"

export const dynamic = "force-dynamic"

export default async function ReportsPage() {
  const r = await loadReport()
  if (r.state === "error") return <ProblemCard problem={r.problem} />
  const d = r.data
  const c = d.coverage
  const s = d.findingsSummary
  const open = d.findings?.filter(isOpenFinding) ?? []
  const active = d.exceptions?.filter((e) => e.active) ?? []
  const dl = (q: string) => `/reports/export?${q}`
  return (
    <div className="max-w-5xl space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Report</h1>
          <p className="text-sm text-muted-foreground">{d.label} · generated <time dateTime={d.generatedAt}>{d.generatedAt}</time></p>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Export">
          <a href={dl("format=md")} className={buttonVariants({ variant: "outline", size: "sm" })} download>Markdown report</a>
          <a href={dl("format=csv&section=promises")} className={buttonVariants({ variant: "outline", size: "sm" })} download>Promises CSV</a>
          {d.findings && <a href={dl("format=csv&section=findings")} className={buttonVariants({ variant: "outline", size: "sm" })} download>Findings CSV</a>}
          {d.exceptions && <a href={dl("format=csv&section=exceptions")} className={buttonVariants({ variant: "outline", size: "sm" })} download>Exceptions CSV</a>}
        </div>
      </div>
      {d.notes.map((n) => <p key={n} role="status" className="rounded-md border p-3 text-sm">{n}</p>)}

      <Card>
        <CardHeader><CardTitle>Promise coverage</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Promises" value={c.total} />
            <Stat label="Anchors confirmed" value={`${c.confirmedPct}%`} hint={`${c.confirmed} of ${c.total}`} />
            <Stat label="Anchors not confirmed" value={c.unconfirmed} hint="Visible to the detector, not yet confirmed" />
            <Stat label="No anchors" value={c.none} hint="Not enforced by code" />
          </div>
          <p className="text-sm text-muted-foreground">
            Enforced in CI: {c.enforced}. By severity:{" "}
            {Object.entries(c.bySeverity).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}.{" "}
            <Link href="/promises" className="underline underline-offset-4">Open the catalogue</Link>
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Open findings</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          {!s ? (
            <p className="text-sm text-muted-foreground">Not available. See the note above.</p>
          ) : (
            <>
              <p className="text-sm">
                <strong>{s.open}</strong> open of {s.total} findings{d.findingsTruncated ? " (first 500)" : ""}. Open means the finding
                matched promises and none of its approvals is approved.
              </p>
              {open.length === 0 ? (
                <p className="text-sm text-muted-foreground">No open findings.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Reported</TableHead>
                      <TableHead>PR or ref</TableHead>
                      <TableHead>Severity</TableHead>
                      <TableHead>Promises</TableHead>
                      <TableHead>Approvals</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {open.slice(0, 50).map((f) => (
                      <TableRow key={f.id}>
                        <TableCell>{f.createdAt.slice(0, 10)}</TableCell>
                        <TableCell className="font-mono text-xs whitespace-normal">{f.prRef ?? f.ref ?? f.headSha?.slice(0, 12) ?? ""}</TableCell>
                        <TableCell><Badge variant={f.severity === "block" ? "destructive" : "outline"}>{f.severity}</Badge></TableCell>
                        <TableCell className="whitespace-normal">
                          {f.matches.map((m) => (
                            <Link key={m.promiseId} href={`/promises/${encodeURIComponent(m.promiseId)}`} className="mr-2 font-mono text-xs underline underline-offset-4">{m.promiseId}</Link>
                          ))}
                        </TableCell>
                        <TableCell>{f.approvalState.length ? f.approvalState.map((a) => a.status).join(", ") : "none"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {open.length > 50 && <p className="text-xs text-muted-foreground">Showing 50 of {open.length}. The CSV has all of them.</p>}
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Exceptions</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          {!d.exceptions ? (
            <p className="text-sm text-muted-foreground">Not available. See the note above.</p>
          ) : (
            <>
              <p className="text-sm">
                <strong>{active.length}</strong> active exceptions across {d.exceptionsChecked} recent pull requests checked.
                {s && Object.keys(s.approvals).length > 0 && (
                  <> Approvals on findings: {Object.entries(s.approvals).map(([k, v]) => `${k} ${v}`).join(", ")}.</>
                )}
              </p>
              {active.length > 0 && (
                <Table>
                  <TableHeader>
                    <TableRow><TableHead>PR</TableHead><TableHead>Promise</TableHead><TableHead>Expires</TableHead><TableHead>Approved by</TableHead></TableRow>
                  </TableHeader>
                  <TableBody>
                    {active.map((e) => (
                      <TableRow key={`${e.prRef}-${e.promiseId}`}>
                        <TableCell className="font-mono text-xs">{e.prRef}</TableCell>
                        <TableCell className="font-mono text-xs">{e.promiseId}</TableCell>
                        <TableCell>{e.expiresAt}</TableCell>
                        <TableCell>{e.deciderRole}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
