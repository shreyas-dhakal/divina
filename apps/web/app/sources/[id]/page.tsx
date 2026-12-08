import Link from "next/link"
import { notFound } from "next/navigation"

import { acceptCandidate, rejectCandidate, runExtraction, saveCandidate } from "../actions"
import { PageHeader } from "@/components/app/page-header"
import { ProblemCard } from "@/components/app/problem"
import { SeverityBadge } from "@/components/app/promise-bits"
import { AutoRefresh } from "@/components/sources/auto-refresh"
import { CandidateStateBadge, Notice, SensitivityBadge, SyncBadge } from "@/components/sources/bits"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { isSeverity } from "@/lib/promises"
import { loadSource } from "@/lib/sources-loader"
import { CANDIDATE_FILTERS, confidenceLabel, isActive, numericStats, parseCandidateFilter, syncView, type Candidate } from "@/lib/sources"

export const dynamic = "force-dynamic"

type Search = Promise<{ state?: string; notice?: string; error?: string }>
const field = "h-8 w-full rounded-lg border border-input bg-background px-2 text-sm dark:bg-input/30"

export default async function SourceDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Search }) {
  const { id } = await params
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) notFound()
  const sp = await searchParams
  const filter = parseCandidateFilter(sp.state)
  const r = await loadSource(id, filter)
  if (r.state === "not-found") notFound()
  return (
    <div className="max-w-4xl space-y-6">
      <Link href="/sources" className="text-sm text-muted-foreground underline-offset-4 hover:underline">← Sources</Link>
      {r.state === "error" && <ProblemCard problem={r.problem} />}
      {r.state === "local" && (
        <Card><CardContent className="py-8 text-center text-sm text-muted-foreground">Sources need the Divina server.</CardContent></Card>
      )}
      {r.state === "ok" && <Body r={r} filter={filter} sp={sp} />}
    </div>
  )
}

function Body({ r, filter, sp }: { r: Extract<Awaited<ReturnType<typeof loadSource>>, { state: "ok" }>; filter: string; sp: { notice?: string; error?: string } }) {
  const { source, csrf } = r
  const view = syncView(source.latestImport, r.import)
  const active = isActive(source.latestImport)
  const stats = r.import ? numericStats(r.import.stats) : []
  return (
    <>
      <PageHeader
        title={source.title}
        description={
          <>
        <span className="flex flex-wrap items-center gap-2">
          <span>{source.kind}</span>
          <SensitivityBadge value={source.sensitivity} />
          <span>v{source.version}</span>
          <span>{source.bytes.toLocaleString("en")} bytes</span>
          <span className="font-mono text-xs" title={source.sha256}>sha256 {source.sha256.slice(0, 12)}…</span>
        </span>
        {source.url && <span className="mt-1 block break-all text-xs">{source.url}</span>}
          </>
        }
      />
      <Notice notice={sp.notice} error={sp.error} />
      <AutoRefresh active={active} />
      <Card>
        <CardHeader><CardTitle>Extraction</CardTitle></CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <SyncBadge view={view} />
            {view.detail && <span className="text-muted-foreground">{view.detail}</span>}
          </div>
          {r.import ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              <dt className="text-muted-foreground">Extractor</dt><dd className="font-mono text-xs">{r.import.extractor}</dd>
              <dt className="text-muted-foreground">Started</dt><dd><time dateTime={r.import.startedAt}>{r.import.startedAt}</time></dd>
              <dt className="text-muted-foreground">Finished</dt><dd>{r.import.finishedAt ? <time dateTime={r.import.finishedAt}>{r.import.finishedAt}</time> : "not yet"}</dd>
              {stats.map(([k, v]) => (<><dt key={`${k}-k`} className="text-muted-foreground">{k}</dt><dd key={`${k}-v`}>{v}</dd></>))}
            </dl>
          ) : (
            <p className="text-muted-foreground">This source has not been extracted.</p>
          )}
          <form action={runExtraction}>
            <input type="hidden" name="csrf" value={csrf} />
            <input type="hidden" name="id" value={source.id} />
            <input type="hidden" name="key" value={crypto.randomUUID()} />
            <Button type="submit" disabled={active}>{r.import ? "Run extraction again" : "Run extraction"}</Button>
          </form>
          <p className="text-xs text-muted-foreground">
            Extraction sends the document text to the configured model, and is rate limited per organisation. Nothing becomes a promise until a person accepts it below.
          </p>
        </CardContent>
      </Card>

      <h2 className="pt-2 text-base font-semibold">Extracted clauses</h2>
      <nav aria-label="Clause state" className="flex flex-wrap gap-1">
        {CANDIDATE_FILTERS.map((f) => (
          <Link key={f} href={`/sources/${source.id}?state=${f}`} aria-current={f === filter ? "page" : undefined}
            className={`rounded-md px-2.5 py-1 text-sm ${f === filter ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted"}`}>
            {f}
          </Link>
        ))}
      </nav>
      {r.candidatesProblem && <ProblemCard problem={r.candidatesProblem} />}
      {!r.candidatesProblem && r.candidates.length === 0 && (
        <Card><CardContent className="py-8 text-center text-sm text-muted-foreground">
          {r.import ? `No ${filter === "all" ? "" : filter + " "}clauses.` : "Run extraction to find clauses."}
        </CardContent></Card>
      )}
      {r.candidates.map((c) => <CandidateCard key={c.id} c={c} csrf={csrf} sourceId={source.id} />)}
      {r.unconverted.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Clauses the extractor skipped ({r.unconverted.length})</CardTitle></CardHeader>
          <CardContent className="space-y-3 text-sm">
            {r.unconverted.map((u, i) => (
              <div key={i}>
                <blockquote className="border-l-2 pl-3">{u.quote}</blockquote>
                <p className="text-xs text-muted-foreground">{u.reason}{u.quoteLocation.locator ? ` · ${u.quoteLocation.locator}` : ""}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </>
  )
}

function CandidateCard({ c, csrf, sourceId }: { c: Candidate; csrf: string; sourceId: string }) {
  const p = c.proposed
  const proposed = JSON.stringify({ id: p.id, promise: p.promise, severity: p.severity, owner: p.owner })
  const editable = c.state === "proposed"
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm">{p.id ?? "(no id)"}</span>
          <CandidateStateBadge state={c.state} />
          {isSeverity(p.severity) && <SeverityBadge severity={p.severity} />}
          <Badge variant="outline">{confidenceLabel(c.confidence)}</Badge>
          {c.edited && <Badge variant="outline">edited</Badge>}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <blockquote className="border-l-2 pl-3">{c.quote}</blockquote>
        {c.quoteLocation.locator && <p className="text-xs text-muted-foreground">{c.quoteLocation.locator}</p>}
        <p className="text-muted-foreground">{c.rationale}</p>
        {c.adjustments.length > 0 && <p className="text-xs text-muted-foreground">Adjusted by the importer: {c.adjustments.join("; ")}</p>}
        {p.value && Object.keys(p.value).length > 0 && <p>Proposed values <span className="font-mono break-all">{JSON.stringify(p.value)}</span></p>}
        {p.scope && Object.keys(p.scope).length > 0 && <p>Proposed scope <span className="font-mono break-all">{JSON.stringify(p.scope)}</span></p>}
        {c.state === "confirmed" && c.promiseId && (
          <p>Became promise <Link href={`/promises/${encodeURIComponent(c.promiseId)}`} className="font-mono underline underline-offset-4">{c.promiseId}</Link></p>
        )}
        {c.state === "rejected" && <p>Rejected: {c.rejectReason}</p>}
        {editable ? (
          <>
            <form className="grid gap-3 sm:grid-cols-2">
              <input type="hidden" name="csrf" value={csrf} />
              <input type="hidden" name="sourceId" value={sourceId} />
              <input type="hidden" name="candidate" value={c.id} />
              <input type="hidden" name="proposed" value={proposed} />
              <input type="hidden" name="key" value={crypto.randomUUID()} />
              <div className="space-y-1">
                <label htmlFor={`id-${c.id}`} className="text-xs font-medium">Promise id</label>
                <Input id={`id-${c.id}`} name="id" defaultValue={p.id ?? ""} />
              </div>
              <div className="space-y-1">
                <label htmlFor={`sev-${c.id}`} className="text-xs font-medium">Severity</label>
                <select id={`sev-${c.id}`} name="severity" defaultValue={p.severity} className={field}>
                  {["info", "review", "block"].map((s) => <option key={s}>{s}</option>)}
                </select>
              </div>
              <div className="space-y-1 sm:col-span-2">
                <label htmlFor={`pr-${c.id}`} className="text-xs font-medium">Promise</label>
                <textarea id={`pr-${c.id}`} name="promise" rows={2} defaultValue={p.promise ?? ""}
                  className="w-full rounded-lg border border-input bg-background p-2 text-sm dark:bg-input/30" />
              </div>
              <div className="space-y-1">
                <label htmlFor={`own-${c.id}`} className="text-xs font-medium">Owner</label>
                <Input id={`own-${c.id}`} name="owner" defaultValue={p.owner ?? ""} />
              </div>
              <div className="flex flex-wrap items-end gap-2 sm:col-span-2">
                <Button type="submit" formAction={acceptCandidate}>Accept as promise</Button>
                <Button type="submit" variant="outline" formAction={saveCandidate}>Save edits</Button>
              </div>
            </form>
            <form action={rejectCandidate} className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="csrf" value={csrf} />
              <input type="hidden" name="sourceId" value={sourceId} />
              <input type="hidden" name="candidate" value={c.id} />
              <input type="hidden" name="key" value={crypto.randomUUID()} />
              <div className="min-w-48 flex-1 space-y-1">
                <label htmlFor={`rej-${c.id}`} className="text-xs font-medium">Reason for rejecting</label>
                <Input id={`rej-${c.id}`} name="reason" maxLength={500} placeholder="Not a commitment" />
              </div>
              <Button type="submit" variant="destructive">Reject</Button>
            </form>
            <p className="text-xs text-muted-foreground">
              Accepting creates the promise from this clause with no code anchors and no enforcement. Add anchors in the repository, then confirm them.
            </p>
          </>
        ) : null}
      </CardContent>
    </Card>
  )
}
