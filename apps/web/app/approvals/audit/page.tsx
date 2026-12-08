import Link from "next/link"

import { ProblemCard } from "@/components/app/problem"
import { AuditTable } from "@/components/approvals/approval-bits"
import { Badge } from "@/components/ui/badge"
import { context, humanClient, load } from "@/lib/review/server"

export const dynamic = "force-dynamic"
export const metadata = { title: "Audit trail · Divina" }

const SHOWN = 200

export default async function AuditPage() {
  const ctx = await context()
  if (ctx.state === "problem") return <ProblemCard problem={ctx.problem} />
  const client = await humanClient(ctx.cfg, ctx.session)
  if (!client) {
    return (
      <ProblemCard problem={{ title: "A human session is needed", detail: "The audit trail is for administrator sessions, not API tokens." }}>
        <Link href="/approvals" className="text-sm underline underline-offset-4">Add one on the approvals page</Link>
      </ProblemCard>
    )
  }
  const [audit, chain] = await Promise.all([
    load("Cannot load the audit trail", () => client.listAudit(SHOWN), { human: true }),
    load("Cannot verify the audit chain", () => client.verifyAudit(), { human: true }),
  ])
  if (audit.state === "problem") return <ProblemCard problem={audit.problem} />
  const events = audit.state === "ok" ? [...audit.data.events].reverse() : []

  return (
    <div className="max-w-5xl">
      <Link href="/approvals" className="text-sm text-muted-foreground underline-offset-4 hover:underline">← Approvals</Link>
      <div className="mt-2 mb-1 flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-semibold">Audit trail</h1>
        {chain.state === "ok" && (chain.data.valid ? <Badge variant="secondary">chain verified</Badge> : <Badge variant="destructive">chain broken</Badge>)}
        {chain.state === "problem" && <Badge variant="outline">chain not verified</Badge>}
      </div>
      <p className="mb-4 text-sm text-muted-foreground">
        Every approval request, decision and exception, newest first.
        {audit.state === "ok" && audit.data.truncated && ` Showing the latest ${SHOWN}; export the full trail with the API.`}{" "}
        Verification is the server&apos;s own hash-chain check. It cannot detect a rewrite by the database owner.
      </p>
      {chain.state === "problem" && <p className="mb-4 text-sm text-destructive">{chain.problem.detail}</p>}
      <AuditTable events={events} />
    </div>
  )
}
