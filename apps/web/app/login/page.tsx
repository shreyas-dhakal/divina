import { cookies } from "next/headers"
import Link from "next/link"
import { redirect } from "next/navigation"

import { LoginForm } from "./login-form"
import { PageHeader } from "@/components/app/page-header"
import { ProblemCard } from "@/components/app/problem"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { loginFormToken, loginNonceCookie } from "@/lib/login-csrf"
import { config, getSession } from "@/lib/server-session"

export const dynamic = "force-dynamic"

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams
  const cfg = config()
  if (!cfg.ok) {
    return <ProblemCard problem={{ title: "Configuration problem", detail: cfg.problems.join("; ") }} />
  }
  if (cfg.config.mode === "local") {
    return (
      <Card className="max-w-lg">
        <CardHeader>
          <CardTitle>No sign-in needed</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p>The app is in local preview mode and reads a PROMISES.md from disk. There is no server to sign in to.</p>
          <Link href="/promises" className="underline underline-offset-4">Go to promises</Link>
        </CardContent>
      </Card>
    )
  }
  if (!error && (await getSession(cfg.config))) redirect("/promises")
  const nonce = (await cookies()).get(loginNonceCookie(cfg.config.cookieSecure))?.value
  const loginToken = nonce ? loginFormToken(nonce, cfg.config.sessionSecret) : ""
  return (
    <div className="max-w-lg">
      <PageHeader title="Sign in" />
      {error === "unauthorised" && (
        <p role="alert" className="mb-4 rounded-md border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive">
          Your session ended or the server no longer accepts it. Paste a token to sign in again.
        </p>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Interim sign-in: admin API token</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Single sign-on is not built yet. For now, paste an admin API token for{" "}
            <span className="font-mono">{cfg.config.org}</span> once. The server exchanges it for a human session that
            you can end or an administrator can revoke; the token itself is not kept. Sessions last at most 8 hours.
          </p>
          <LoginForm loginToken={loginToken} />
        </CardContent>
      </Card>
    </div>
  )
}
