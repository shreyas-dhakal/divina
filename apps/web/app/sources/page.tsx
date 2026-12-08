import Link from "next/link"

import { AddSourceForm } from "@/components/sources/add-source-form"
import { SensitivityBadge, SyncBadge } from "@/components/sources/bits"
import { ProblemCard } from "@/components/app/problem"
import { Card, CardContent } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { loadSources } from "@/lib/sources-loader"
import { syncView } from "@/lib/sources"

export const dynamic = "force-dynamic"

export default async function SourcesPage() {
  const r = await loadSources()
  return (
    <div className="max-w-5xl space-y-4">
      <h1 className="text-xl font-semibold tracking-tight">Sources</h1>
      <p className="text-sm text-muted-foreground">
        Documents Divina reads commitments from. Add one, run extraction, then review the clauses it found.
      </p>
      {r.state === "error" && <ProblemCard problem={r.problem} />}
      {r.state === "local" && (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            Sources are managed on the Divina server. This app is in local preview mode, so there is nothing to show.
          </CardContent>
        </Card>
      )}
      {r.state === "ok" && (
        <>
          <AddSourceForm csrf={r.csrf} idempotencyKey={crypto.randomUUID()} />
          {r.items.length === 0 ? (
            <Card>
              <CardContent className="py-8 text-center text-sm text-muted-foreground">No sources yet. Connect one above.</CardContent>
            </Card>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Title</TableHead>
                  <TableHead>Kind</TableHead>
                  <TableHead>Sensitivity</TableHead>
                  <TableHead>Version</TableHead>
                  <TableHead>Updated</TableHead>
                  <TableHead>Extraction</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {r.items.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="whitespace-normal">
                      <Link href={`/sources/${s.id}`} className="font-medium underline-offset-4 hover:underline">{s.title}</Link>
                      {s.url && <div className="max-w-xs truncate text-xs text-muted-foreground">{s.url}</div>}
                    </TableCell>
                    <TableCell>{s.kind}</TableCell>
                    <TableCell><SensitivityBadge value={s.sensitivity} /></TableCell>
                    <TableCell>v{s.version}</TableCell>
                    <TableCell><time dateTime={s.updatedAt}>{s.updatedAt.slice(0, 10)}</time></TableCell>
                    <TableCell><SyncBadge view={syncView(s.latestImport)} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </>
      )}
    </div>
  )
}
