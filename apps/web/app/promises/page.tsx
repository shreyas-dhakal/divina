import Link from "next/link"

import { CodeStatusBadge, EnforceBadge, ErrorList, SeverityBadge } from "@/components/app/promise-bits"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { codeStatus } from "@/lib/anchors"
import { filterPromises, formatKv, isSeverity, loadPromises } from "@/lib/promises"

export const dynamic = "force-dynamic"

type Search = Promise<{ severity?: string; q?: string }>

export default async function PromisesPage({ searchParams }: { searchParams: Search }) {
  const { severity, q } = await searchParams
  const sev = isSeverity(severity) ? severity : undefined
  const result = loadPromises()

  const href = (s?: string) => {
    const p = new URLSearchParams()
    if (s) p.set("severity", s)
    if (q) p.set("q", q)
    const qs = p.toString()
    return qs ? `/promises?${qs}` : "/promises"
  }

  if (!result.ok) {
    return (
      <Section file={result.file}>
        <Card className="border-destructive">
          <CardHeader>
            <CardTitle>Cannot show promises</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p>{result.reason}</p>
            <ErrorList file={result.file} errors={result.errors} />
          </CardContent>
        </Card>
      </Section>
    )
  }

  const rows = filterPromises(result.promises, { severity: sev, q })

  return (
    <Section file={result.file}>
      {result.errors.length > 0 && (
        <Card className="mb-4 border-destructive">
          <CardHeader>
            <CardTitle>
              {result.errors.length} problem{result.errors.length === 1 ? "" : "s"} in the file
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ErrorList file={result.file} errors={result.errors} />
          </CardContent>
        </Card>
      )}
      <form action="/promises" className="mb-4 flex flex-wrap items-center gap-2">
        <Input name="q" defaultValue={q ?? ""} placeholder="Search id, promise, source, owner" className="max-w-sm" />
        {sev && <input type="hidden" name="severity" value={sev} />}
        <Button type="submit" variant="secondary">
          Search
        </Button>
        <div className="flex gap-1" role="group" aria-label="Severity">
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
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <p className="mt-3 text-xs text-muted-foreground">
        {rows.length} of {result.promises.length} promises
      </p>
    </Section>
  )
}

function Section({ file, children }: { file: string; children: React.ReactNode }) {
  return (
    <div>
      <h1 className="text-xl font-semibold tracking-tight">Promises</h1>
      <p className="mb-4 font-mono text-xs text-muted-foreground">{file}</p>
      {children}
    </div>
  )
}
