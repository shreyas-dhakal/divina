import Link from "next/link"

import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { Approval, ApprovalDecision, AuditEvent } from "@/lib/review/api"
import {
  APPROVAL_KINDS, APPROVAL_STATES, badgeVariantForState, describeRemaining, exceptionView, formatTime, KIND_LABEL, proposedEntries, withParams,
} from "@/lib/review/view"
import { cn } from "@/lib/utils"

export function StateBadge({ state }: { state: Approval["state"] }) {
  return <Badge variant={badgeVariantForState(state)}>{state}</Badge>
}

export function KindBadge({ kind }: { kind: Approval["kind"] }) {
  return <Badge variant="outline">{KIND_LABEL[kind]}</Badge>
}

/** Show a pending exception request or the lifecycle of an exception that was granted. */
export function ExceptionStatus({ approval, now }: { approval: Approval; now?: number }) {
  const v = exceptionView(approval, now)
  if (v.state === "none") return null
  if (v.state === "requested") return <Badge variant="outline">exception requested</Badge>
  if (v.state === "active") {
    return (
      <span className="inline-flex flex-wrap items-center gap-1">
        <Badge variant="secondary">exception active</Badge>
        <span className="text-xs text-muted-foreground">until {formatTime(v.expiresAt)} ({describeRemaining(v.remainingMs)})</span>
      </span>
    )
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Badge variant="destructive">exception expired</Badge>
      <span className="text-xs text-muted-foreground">on {formatTime(v.expiresAt)}</span>
    </span>
  )
}

export function ApprovalFilterBar({ status, kind }: { status?: string; kind?: string }) {
  const link = (s?: string, k?: string) => withParams("/approvals", { status: s, kind: k && k !== "all" ? k : undefined })
  const pill = (on: boolean) => cn(buttonVariants({
    variant: on ? "secondary" : "ghost",
    size: "sm",
    className: on ? "bg-accent text-accent-foreground" : "text-muted-foreground",
  }))
  return (
    <div className="mb-4 space-y-1.5">
      <div className="flex flex-wrap gap-1" role="group" aria-label="State">
        {[undefined, ...APPROVAL_STATES].map((s) => (
          <Link key={s ?? "any"} href={link(s, kind)} aria-current={status === s ? "true" : undefined} className={pill(status === s)}>
            {s ?? "Any state"}
          </Link>
        ))}
      </div>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Kind">
        {APPROVAL_KINDS.map((k) => (
          <Link key={k} href={link(status, k)} aria-current={(kind ?? "all") === k ? "true" : undefined} className={pill((kind ?? "all") === k)}>
            {k === "all" ? "All kinds" : KIND_LABEL[k]}
          </Link>
        ))}
      </div>
    </div>
  )
}

export function ProposedChange({ change }: { change: Approval["proposedChange"] }) {
  const entries = proposedEntries(change)
  if (entries.length === 0) return <p className="text-sm text-muted-foreground">No field changes. The decision applies to the request as written.</p>
  return (
    <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm wrap-anywhere">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="font-mono text-xs">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export function DecisionList({ decisions }: { decisions: ApprovalDecision[] }) {
  if (decisions.length === 0) return <p className="text-sm text-muted-foreground">No decisions yet.</p>
  return (
    <ol className="divide-y text-sm">
      {decisions.map((d, i) => (
        <li key={i} className="space-y-1 py-3 wrap-anywhere first:pt-0 last:pb-0">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={d.decision === "reject" ? "destructive" : "secondary"}>{d.decision}</Badge>
            <span className="text-xs text-muted-foreground">
              {d.deciderRole} · {formatTime(d.decidedAt)}
            </span>
            {d.exceptionExpiresAt && <span className="text-xs text-muted-foreground">expires {formatTime(d.exceptionExpiresAt)}</span>}
          </div>
          <p className="whitespace-pre-wrap">{d.note}</p>
          {d.source && <p className="text-xs text-muted-foreground">Source: {d.source}</p>}
        </li>
      ))}
    </ol>
  )
}

const field = "w-full min-w-0 rounded-md border border-input bg-card px-3 py-2 text-base outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring md:text-sm dark:bg-input/20"

/** The decision form. A reason is always required; approve needs a source; an exception needs an expiry. */
export function DecisionForm({
  approval, csrf, action, idempotencyKey,
}: { approval: Approval; csrf: string; action: (form: FormData) => Promise<void>; idempotencyKey: string }) {
  const isException = approval.kind === "exception"
  const isRepoEdit = approval.kind === "repo_edit"
  return (
    <form action={action} className="space-y-4" aria-label="Decide">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="id" value={approval.id} />
      <input type="hidden" name="kind" value={approval.kind} />
      <input type="hidden" name="key" value={idempotencyKey} />
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Reason (required)</span>
        <textarea name="note" required maxLength={2000} rows={3} className={field + " block resize-y"} />
      </label>
      {!isException && (
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Source for approval</span>
          <Input name="source" maxLength={2000} placeholder="For example, a contract clause or ticket" />
          <span className="mt-1 block text-xs text-muted-foreground">Needed to approve. Not used for the other decisions.</span>
        </label>
      )}
      {!isRepoEdit && (
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Exception expiry (UTC end of day)</span>
          <Input name="expires" type="date" className="block max-w-48 dark:scheme-dark" />
          <span className="mt-1 block text-xs text-muted-foreground">Needed to grant an exception. At most 365 days ahead.</span>
        </label>
      )}
      <fieldset className="flex flex-wrap gap-2">
        <legend className="sr-only">Decision</legend>
        {!isException && <Button type="submit" name="decision" value="approve">Approve</Button>}
        {!isRepoEdit && <Button type="submit" name="decision" value="exception" variant={isException ? "default" : "outline"}>Grant exception</Button>}
        <Button type="submit" name="decision" value="request_changes" variant="outline">Request changes</Button>
        <Button type="submit" name="decision" value="reject" variant="destructive">Reject</Button>
      </fieldset>
      <p className="text-xs text-muted-foreground">
        The server records approve, reject or exception. “Request changes” is recorded as a rejection whose reason starts with “Changes requested:”.
        {approval.requiredDecisions > 1 && ` ${approval.requiredDecisions} agreeing decisions are required.`}
      </p>
    </form>
  )
}

export function ExceptionRequestForm({
  csrf, action, idempotencyKey, promiseIds, findingId, prUrl, returnTo,
}: {
  csrf: string
  action: (form: FormData) => Promise<void>
  idempotencyKey: string
  promiseIds: string[]
  findingId?: string
  prUrl?: string
  returnTo: string
}) {
  return (
    <form action={action} className="space-y-4" aria-label="Request an exception">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="key" value={idempotencyKey} />
      <input type="hidden" name="returnTo" value={returnTo} />
      {findingId && <input type="hidden" name="findingId" value={findingId} />}
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Promise</span>
        <select name="promiseId" required className={field + " h-9 max-w-sm py-1 dark:scheme-dark"}>
          {promiseIds.map((id) => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Pull request link</span>
        <Input name="prUrl" type="url" required defaultValue={prUrl ?? ""} placeholder="https://github.com/owner/name/pull/1" />
      </label>
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Why an exception is justified</span>
        <textarea name="summary" required maxLength={2000} rows={3} className={field + " block resize-y"} />
      </label>
      <Button type="submit">Request exception</Button>
      <p className="text-xs text-muted-foreground">A person with approval rights sets the expiry when they grant it. Needs an API token with approvals:request.</p>
    </form>
  )
}

export function AuditTable({ events }: { events: AuditEvent[] }) {
  if (events.length === 0) {
    return <Card><CardContent className="text-muted-foreground">No audit events.</CardContent></Card>
  }
  return (
    <Card className="py-0">
      <Table aria-label="Audit events" className="min-w-[46rem]">
        <TableHeader>
          <TableRow className="bg-muted/50">
            {["#", "When", "Actor", "Action", "Subject", "Hash"].map((h) => <TableHead key={h} scope="col">{h}</TableHead>)}
          </TableRow>
        </TableHeader>
        <TableBody>
          {events.map((e) => (
            <TableRow key={e.seq}>
              <TableCell className="align-top font-mono text-xs text-muted-foreground">{e.seq}</TableCell>
              <TableCell className="align-top text-xs text-muted-foreground tabular-nums">{formatTime(e.at)}</TableCell>
              <TableCell className="min-w-28 align-top font-mono text-xs wrap-anywhere whitespace-normal">{e.actorKind}:{e.actorId}</TableCell>
              <TableCell className="min-w-40 align-top wrap-anywhere whitespace-normal">{e.action}</TableCell>
              <TableCell className="min-w-44 align-top font-mono text-xs wrap-anywhere whitespace-normal">
                {e.subjectKind === "approval" ? <Link href={`/approvals/${e.subjectId}`} className="underline underline-offset-4">{e.subjectKind}:{e.subjectId}</Link> : `${e.subjectKind}:${e.subjectId}`}
              </TableCell>
              <TableCell className="align-top font-mono text-xs text-muted-foreground" title={e.hash}>{e.hash.slice(0, 10)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  )
}
