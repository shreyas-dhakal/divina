import Link from "next/link"

import { PageHeader } from "@/components/app/page-header"

import { CodeStatusBadge, EnforceBadge, ErrorList, SeverityBadge } from "@/components/app/promise-bits"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { codeStatus } from "@/lib/anchors"
import { loadCatalogue } from "@/lib/catalogue"
import { ProblemCard } from "@/components/app/problem"
import { filterPromises, formatKv, isSeverity } from "@/lib/promises"

export const dynamic = "force-dynamic"

type Search = Promise<{ severity?: string; q?: string }>

export default async function PromisesPage({ searchParams }: { searchParams: Search }) {
  const { severity, q } = await searchParams
  const sev = isSeverity(severity) ? severity : undefined
  const result = await loadCatalogue()

  const href = (s?: string) => {
    const p = new URLSearchParams()
    if (s) p.set("severity", s)
    if (q) p.set("q", q)
    const qs = p.toString()
    return qs ? `/promises?${qs}` : "/promises"
  }

  if (result.state === "error") {
    return (
      <Section label={result.label}>
        <ProblemCard problem={result.problem}>
          <ErrorList file={result.label} errors={result.parseErrors} />
        </ProblemCard>
      </Section>
    )
  }

  const rows = filterPromises(result.promises, { severity: sev, q })

  return (
    <Section label={result.label} mode={result.mode}>
      {result.parseErrors.length > 0 && (
        <Card className="mb-6 border-destructive/40">
          <CardHeader>
            <CardTitle>
              {result.parseErrors.length} problem{result.parseErrors.length === 1 ? "" : "s"} in the file
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ErrorList file={result.label} errors={result.parseErrors} />
          </CardContent>
        </Card>
      )}
      <form action="/promises" className="mb-6 flex flex-wrap items-center gap-2">
        <Input name="q" aria-label="Search promises" defaultValue={q ?? ""} placeholder="Search id, promise, source, owner" className="max-w-sm" />
        {sev && <input type="hidden" name="severity" value={sev} />}
        <Button type="submit" variant="secondary">
          Search
        </Button>
        <div className="ml-auto flex gap-1" role="group" aria-label="Severity">
          {[undefined, "block", "review", "info"].map((s) => (
            <Button key={s ?? "all"} variant={sev === s ? "default" : "outline"} size="sm" render={<Link href={href(s)} />}>
              {s ?? "all"}
            </Button>
          ))}
        </div>
      </form>
      {rows.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            {result.promises.length === 0
              ? "No promises in this file yet."
              : "No promises match this filter."}
          </CardContent>
        </Card>
      ) : (
        <Card className="py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Promise</TableHead>
              <TableHead>Severity</TableHead>
              <TableHead>Owner</TableHead>
              <TableHead>Source</TableHead>
              <TableHead>Scope</TableHead>
              <TableHead>Value</TableHead>
              <TableHead>Code</TableHead>
              {result.mode === "server" && <TableHead>Rev</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((p) => (
              <TableRow key={p.id}>
                <TableCell className="max-w-xs whitespace-normal">
                  <Link href={`/promises/${encodeURIComponent(p.id)}`} className="font-mono text-xs font-medium underline-offset-4 hover:underline">
                    {p.id}
                  </Link>
                  <div className="text-muted-foreground">{p.promise}</div>
                </TableCell>
                <TableCell>
                  <div className="flex gap-1">
                    <SeverityBadge severity={p.severity} />
                    <EnforceBadge enforce={p.enforce} />
                  </div>
                </TableCell>
                <TableCell>{p.owner ?? "-"}</TableCell>
                <TableCell className="whitespace-normal">{p.source}</TableCell>
                <TableCell className="font-mono text-xs whitespace-normal">{formatKv(p.scope).join(", ") || "-"}</TableCell>
                <TableCell className="font-mono text-xs whitespace-normal">{formatKv(p.value).join(", ") || "-"}</TableCell>
                <TableCell>
                  <CodeStatusBadge status={codeStatus(p)} />
                </TableCell>
                {result.mode === "server" && (
                  <TableCell className="font-mono text-xs">{p.meta ? `r${p.meta.rev}` : "-"}</TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
        </Card>
      )}
      <p className="mt-4 text-xs text-muted-foreground">
        {rows.length} of {result.promises.length} promises
      </p>
    </Section>
  )
}

function Section({ label, mode, children }: { label: string; mode?: "server" | "local"; children: React.ReactNode }) {
  return (
    <div>
      <PageHeader
        title="Promises"
        description={
          <span className="font-mono text-xs">
            {mode === "local" ? "Local preview · " : mode === "server" ? "Server · " : ""}
            {label}
          </span>
        }
      />
      {children}
    </div>
  )
}
