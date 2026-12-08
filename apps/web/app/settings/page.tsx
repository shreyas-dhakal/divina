import Link from "next/link"

import { PageHeader } from "@/components/app/page-header"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { config } from "@/lib/server-session"

export const dynamic = "force-dynamic"

export default function SettingsPage() {
  const cfg = config()
  const c = cfg.ok ? cfg.config : null
  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="Settings" description="Connection details, API tokens and connectors." />
      <Card>
        <CardHeader>
          <CardTitle>Connection</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[8rem_1fr] gap-y-3 text-sm">
            <dt className="text-muted-foreground">Data source</dt>
            <dd>{c?.mode === "server" ? "Divina server" : "Local preview (PROMISES.md on disk)"}</dd>
            {c?.mode === "server" && (
              <>
                <dt className="text-muted-foreground">Server</dt>
                <dd className="font-mono text-xs">{c.serverUrl}</dd>
                <dt className="text-muted-foreground">Organisation</dt>
                <dd className="font-mono text-xs">{c.org}</dd>
                <dt className="text-muted-foreground">Project</dt>
                <dd className="font-mono text-xs">{c.project}</dd>
                <dt className="text-muted-foreground">Sign-in</dt>
                <dd>
                  Human session minted from an admin API token <Badge variant="outline">interim</Badge>
                </dd>
              </>
            )}
          </dl>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>
            <Link href="/settings/tokens" className="underline-offset-4 hover:underline">API tokens →</Link>
          </CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          Create tokens for agents and CI, and revoke them. Needs an administrator session.
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>
            <Link href="/settings/connectors" className="underline-offset-4 hover:underline">Connectors →</Link>
          </CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          Link Confluence, Zendesk, Stripe and other systems, check them and see their sync runs.
        </CardContent>
      </Card>
      <p className="text-xs text-muted-foreground">
        Members, routing, projects and privacy settings are not built yet.
      </p>
    </div>
  )
}
