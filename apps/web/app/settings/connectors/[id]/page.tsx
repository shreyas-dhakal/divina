import Link from "next/link"
import { redirect } from "next/navigation"
import { PageHeader } from "@/components/app/page-header"

import { ProblemCard } from "@/components/app/problem"
import { StatusBadge } from "@/components/app/status-badge"
import { Card, CardContent } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ApiError, type ConnectorItem } from "@/lib/api"
import { problemFrom } from "@/lib/catalogue"
import { formatDuration } from "@/lib/connector-status"
import { config, requireClient } from "@/lib/server-session"
import { relativeTime } from "@/lib/token-form"

export const dynamic = "force-dynamic"

export default async function RunHistoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ cursor?: string }>
}) {
  const { id } = await params
  const { cursor } = await searchParams
  const cfg = config()
  if (!cfg.ok) return <Page title="Run history"><ProblemCard problem={{ title: "Configuration problem", detail: cfg.problems.join("; ") }} /></Page>
  if (cfg.config.mode === "local") {
    return (
      <Page title="Run history">
        <Card><CardContent className="py-8 text-center text-sm text-muted-foreground">Connectors are unavailable in local preview mode.</CardContent></Card>
      </Page>
    )
  }
  const { client } = await requireClient(cfg.config)
  let connector: ConnectorItem
  let runs
  try {
    ;[connector, runs] = await Promise.all([client.getConnector(id), client.listConnectorRuns(id, { limit: 25, cursor })])
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    return (
      <Page title="Run history">
        <ProblemCard problem={problemFrom(e, "Cannot load run history")}>
          {e instanceof ApiError && e.status === 403 && <p>This needs an admin token. Sign out and sign in with one.</p>}
        </ProblemCard>
      </Page>
    )
  }
  return (
    <Page title={`Run history: ${connector.name}`}>
      <p className="mb-4 text-sm text-muted-foreground">
        <span className="font-mono text-xs">{connector.type}</span> · {connector.enabled ? "enabled" : "disabled"}
      </p>
      {runs.items.length === 0 ? (
        <Card><CardContent className="py-8 text-center text-sm text-muted-foreground">No runs yet. This connector has not synced.</CardContent></Card>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Status</TableHead>
              <TableHead>Started</TableHead>
              <TableHead>Duration</TableHead>
              <TableHead>Items seen</TableHead>
              <TableHead>Items new</TableHead>
              <TableHead>Error</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {runs.items.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="whitespace-normal"><StatusBadge status={r.status} /></TableCell>
                <TableCell><time dateTime={r.startedAt} title={r.startedAt}>{relativeTime(r.startedAt)}</time></TableCell>
                <TableCell>{formatDuration(r.startedAt, r.finishedAt)}</TableCell>
                <TableCell>{r.itemsSeen}</TableCell>
                <TableCell>{r.itemsNew}</TableCell>
                <TableCell className="whitespace-normal">
                  {r.errorCode ? <StatusBadge status="failed" errorCode={r.errorCode} /> : "none"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {runs.nextCursor && (
        <p className="mt-3 text-sm">
          <Link href={`/settings/connectors/${encodeURIComponent(id)}?cursor=${encodeURIComponent(runs.nextCursor)}`} className="underline underline-offset-4">
            Older runs →
          </Link>
        </p>
      )}
    </Page>
  )
}

function Page({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="max-w-5xl space-y-6">
      <Link href="/settings/connectors" className="text-sm text-muted-foreground underline-offset-4 hover:underline">
        ← Connectors
      </Link>
      <PageHeader title={title} />
      {children}
    </div>
  )
}
