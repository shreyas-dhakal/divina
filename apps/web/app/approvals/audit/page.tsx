import { ArrowLeft } from "lucide-react"
import Link from "next/link"

import { Notice } from "@/components/app/notice"
import { PageHeader } from "@/components/app/page-header"
import { ProblemCard } from "@/components/app/problem"
import { AuditTable } from "@/components/approvals/approval-bits"
import { Badge } from "@/components/ui/badge"
import { buttonVariants } from "@/components/ui/button"
import { context, humanClient, load } from "@/lib/review/server"
import { cn } from "@/lib/utils"

export const dynamic = "force-dynamic"
export const metadata = { title: "Audit trail · Divina" }

const SHOWN = 200

export default async function AuditPage() {
  const ctx = await context()
  if (ctx.state === "problem") return <ProblemCard problem={ctx.problem} />
  const client = humanClient(ctx.cfg, ctx.session)
  const [audit, chain] = await Promise.all([
    load("Cannot load the audit trail", () => client.listAudit(SHOWN), { human: true }),
    load("Cannot verify the audit chain", () => client.verifyAudit(), { human: true }),
  ])
  if (audit.state === "problem") return <ProblemCard problem={audit.problem} />
  const events = audit.state === "ok" ? [...audit.data.events].reverse() : []

  return (
    <>
      <Link href="/approvals" className={cn(buttonVariants({ variant: "ghost", size: "sm", className: "mb-3 -ml-2 text-muted-foreground" }))}>
        <ArrowLeft data-icon="inline-start" aria-hidden="true" /> Approvals
      </Link>
      <PageHeader
        title="Audit trail"
        description={
          <>
            Every approval request, decision and exception, newest first.
            {audit.state === "ok" && audit.data.truncated && ` Showing the latest ${SHOWN}; export the full trail with the API.`}{" "}
            Verification is the server&apos;s own hash-chain check. It cannot detect a rewrite by the database owner.
          </>
        }
        actions={
          <>
            {chain.state === "ok" && (chain.data.valid ? <Badge variant="secondary">chain verified</Badge> : <Badge variant="destructive">chain broken</Badge>)}
            {chain.state === "problem" && <Badge variant="outline">chain not verified</Badge>}
          </>
        }
      />
      {chain.state === "problem" && <Notice kind="error">{chain.problem.detail}</Notice>}
      <AuditTable events={events} />
    </>
  )
}
