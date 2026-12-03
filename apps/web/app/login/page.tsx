import Link from "next/link"
import { redirect } from "next/navigation"

import { LoginForm } from "./login-form"
import { ProblemCard } from "@/components/app/problem"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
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
  return (
    <div className="max-w-lg space-y-4">
      <h1 className="text-xl font-semibold tracking-tight">Sign in</h1>
      {error === "unauthorised" && (
        <p role="alert" className="rounded-md border border-destructive p-3 text-sm">
          Your session ended or the server no longer accepts your token. Paste a token to sign in again.
        </p>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Interim sign-in: admin API token</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Single sign-on is not built yet. For now, paste an admin API token for{" "}
            <span className="font-mono">{cfg.config.org}</span> once. It stays on the server in an encrypted session
            cookie and is never sent to your browser in the clear. Sessions last 8 hours.
          </p>
          <LoginForm />
        </CardContent>
      </Card>
    </div>
  )
}
