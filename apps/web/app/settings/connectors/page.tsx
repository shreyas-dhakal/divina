import Link from "next/link"
import { redirect } from "next/navigation"
import { PageHeader } from "@/components/app/page-header"

import { ConnectorsView } from "./connectors-view"
import { ProblemCard } from "@/components/app/problem"
import { Card, CardContent } from "@/components/ui/card"
import { ApiError, type ConnectorItem, type ConnectorType } from "@/lib/api"
import { problemFrom } from "@/lib/catalogue"
import { config, requireClient } from "@/lib/server-session"

export const dynamic = "force-dynamic"

export default async function ConnectorsPage() {
  const cfg = config()
  if (!cfg.ok) return <Page><ProblemCard problem={{ title: "Configuration problem", detail: cfg.problems.join("; ") }} /></Page>
  if (cfg.config.mode === "local") {
    return (
      <Page>
        <Card>
          <CardContent className="space-y-2 py-8 text-center text-sm text-muted-foreground">
            <p className="font-medium text-foreground">Connectors are unavailable in local preview</p>
            <p>
              Connectors are stored and run by the Divina server. This app is in local preview mode (reading PROMISES.md from
              disk), so there is no server to hold them. Set <code className="font-mono text-xs">DIVINA_SERVER_URL</code> to use this page.
            </p>
          </CardContent>
        </Card>
      </Page>
    )
  }
  const { client, session } = await requireClient(cfg.config)
  let connectors: ConnectorItem[]
  let types: ConnectorType[]
  try {
    ;[connectors, types] = await Promise.all([client.listConnectors(), client.listConnectorTypes()])
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    return (
      <Page>
        <ProblemCard problem={problemFrom(e, "Cannot load connectors")}>
          {e instanceof ApiError && e.status === 403 && <p>Managing connectors needs an admin token. Sign out and sign in with one.</p>}
          {e instanceof ApiError && e.status === 404 && <p>This server does not have the connectors API. Upgrade the Divina server.</p>}
        </ProblemCard>
      </Page>
    )
  }
  return (
    <Page>
      <ConnectorsView connectors={connectors} types={types} csrf={session.csrf} />
    </Page>
  )
}

function Page({ children }: { children: React.ReactNode }) {
  return (
    <div className="max-w-5xl space-y-6">
      <Link href="/settings" className="text-sm text-muted-foreground underline-offset-4 hover:underline">
        ← Settings
      </Link>
      <PageHeader title="Connectors" description="Read-only links to the systems Divina pulls documents, accounts and tickets from." />
      {children}
    </div>
  )
}
