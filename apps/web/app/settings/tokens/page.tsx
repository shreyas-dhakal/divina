import Link from "next/link"

import { revokeToken } from "../../actions"
import { CreateTokenForm } from "./create-form"
import { ProblemCard } from "@/components/app/problem"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { PageHeader } from "@/components/app/page-header"
import { Card, CardContent } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ApiError, type TokenItem } from "@/lib/api"
import { problemFrom } from "@/lib/catalogue"
import { config, requireClient } from "@/lib/server-session"
import { relativeTime } from "@/lib/token-form"
import { redirect } from "next/navigation"

export const dynamic = "force-dynamic"

export default async function TokensPage({ searchParams }: { searchParams: Promise<{ error?: string; revoked?: string }> }) {
  const sp = await searchParams
  const cfg = config()
  if (!cfg.ok) return <ProblemCard problem={{ title: "Configuration problem", detail: cfg.problems.join("; ") }} />
  if (cfg.config.mode === "local") {
    return (
      <Page>
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            Tokens are managed on the Divina server. This app is in local preview mode, so there is nothing to manage.
          </CardContent>
        </Card>
      </Page>
    )
  }
  const { client, session } = await requireClient(cfg.config)
  let tokens: TokenItem[] = []
  try {
    tokens = await client.listTokens()
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    return (
      <Page>
        <ProblemCard problem={problemFrom(e, "Cannot load tokens")}>
          {e instanceof ApiError && e.status === 403 && (
            <p>Managing tokens needs an admin token. Sign out and sign in with one.</p>
          )}
        </ProblemCard>
      </Page>
    )
  }
  return (
    <Page>
      {sp.error && <p role="alert" className="mb-4 rounded-md border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive">{sp.error}</p>}
      {sp.revoked && <p role="status" className="mb-4 rounded-md border bg-muted px-3.5 py-2.5 text-sm">Token revoked.</p>}
      <CreateTokenForm csrf={session.csrf} idempotencyKey={crypto.randomUUID()} projects={[cfg.config.project]} />
      <h2 className="mt-8 mb-3 text-base font-semibold">Existing tokens</h2>
      {tokens.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">No tokens yet.</CardContent>
        </Card>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Prefix</TableHead>
              <TableHead>Scopes</TableHead>
              <TableHead>Project</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tokens.map((t) => (
              <TableRow key={t.id}>
                <TableCell className="whitespace-normal">
                  <div className="font-medium">{t.name}</div>
                  <div className="text-xs text-muted-foreground">{t.kind}</div>
                </TableCell>
                <TableCell className="font-mono text-xs">{t.prefix}…</TableCell>
                <TableCell className="font-mono text-xs whitespace-normal">{t.scopes.join(", ")}</TableCell>
                <TableCell>{t.projects ? t.projects.join(", ") : "all"}</TableCell>
                <TableCell>
                  {t.status === "revoked" ? (
                    <Badge variant="outline">revoked</Badge>
                  ) : t.status === "expired" ? (
                    <Badge variant="outline">expired</Badge>
                  ) : (
                    <time dateTime={t.expiresAt} title={t.expiresAt}>{relativeTime(t.expiresAt)}</time>
                  )}
                </TableCell>
                <TableCell>
                  {t.lastUsedAt ? <time dateTime={t.lastUsedAt}>{relativeTime(t.lastUsedAt)}</time> : "not recorded"}
                </TableCell>
                <TableCell>
                  {t.status === "active" && (
                    <form action={revokeToken}>
                      <input type="hidden" name="csrf" value={session.csrf} />
                      <input type="hidden" name="id" value={t.id} />
                      <Button type="submit" variant="destructive" size="sm" aria-label={`Revoke token ${t.name}`}>
                        Revoke
                      </Button>
                    </form>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <p className="mt-3 text-xs text-muted-foreground">
        “Last used” is not recorded by the server yet. Only the token prefix is stored; secrets cannot be shown again.
      </p>
    </Page>
  )
}

function Page({ children }: { children: React.ReactNode }) {
  return (
    <div className="max-w-5xl space-y-6">
      <Link href="/settings" className="text-sm text-muted-foreground underline-offset-4 hover:underline">
        ← Settings
      </Link>
      <PageHeader title="API tokens" description="Create tokens for agents and CI, and revoke them." />
      {children}
    </div>
  )
}
