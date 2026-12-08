import Link from "next/link"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { Approval, ApprovalDecision, AuditEvent } from "@/lib/review/api"
import {
  APPROVAL_KINDS, APPROVAL_STATES, badgeVariantForState, describeRemaining, exceptionView, formatTime, KIND_LABEL, proposedEntries, withParams,
} from "@/lib/review/view"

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
  const pill = (on: boolean) => `rounded-md border px-2.5 py-1 text-sm ${on ? "bg-secondary font-medium" : "hover:bg-accent"}`
  return (
    <div className="mb-4 space-y-2">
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
    <dl className="grid grid-cols-[7rem_1fr] gap-y-1 text-sm">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="font-mono text-xs break-all">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export function DecisionList({ decisions }: { decisions: ApprovalDecision[] }) {
  if (decisions.length === 0) return <p className="text-sm text-muted-foreground">No decisions yet.</p>
  return (
    <ol className="space-y-2 text-sm">
      {decisions.map((d, i) => (
        <li key={i} className="rounded-md border p-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={d.decision === "reject" ? "destructive" : "secondary"}>{d.decision}</Badge>
            <span className="text-xs text-muted-foreground">
              {d.deciderRole} · {formatTime(d.decidedAt)}
            </span>
            {d.exceptionExpiresAt && <span className="text-xs text-muted-foreground">expires {formatTime(d.exceptionExpiresAt)}</span>}
          </div>
          <p className="mt-1 whitespace-pre-wrap">{d.note}</p>
          {d.source && <p className="mt-1 text-xs text-muted-foreground">Source: {d.source}</p>}
        </li>
      ))}
    </ol>
  )
}

const field = "w-full rounded-lg border bg-transparent px-2.5 py-1.5 text-sm"

/** The decision form. A reason is always required; approve needs a source; an exception needs an expiry. */
export function DecisionForm({
  approval, csrf, action, idempotencyKey,
}: { approval: Approval; csrf: string; action: (form: FormData) => Promise<void>; idempotencyKey: string }) {
  const isException = approval.kind === "exception"
  const isRepoEdit = approval.kind === "repo_edit"
  return (
    <form action={action} className="space-y-3" aria-label="Decide">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="id" value={approval.id} />
      <input type="hidden" name="kind" value={approval.kind} />
      <input type="hidden" name="key" value={idempotencyKey} />
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Reason (required)</span>
        <textarea name="note" required maxLength={2000} rows={3} className={field} />
      </label>
      {!isException && (
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Source for approval</span>
          <input name="source" maxLength={2000} className={field} placeholder="Where this is authorised, for example a contract clause or ticket" />
          <span className="text-xs text-muted-foreground">Needed to approve. Not used for the other decisions.</span>
        </label>
      )}
      {!isRepoEdit && (
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Exception expiry (UTC end of day)</span>
          <input name="expires" type="date" className={field + " max-w-48"} />
          <span className="text-xs text-muted-foreground">Needed to grant an exception. At most 365 days ahead.</span>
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
    <form action={action} className="space-y-3" aria-label="Request an exception">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="key" value={idempotencyKey} />
      <input type="hidden" name="returnTo" value={returnTo} />
      {findingId && <input type="hidden" name="findingId" value={findingId} />}
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Promise</span>
        <select name="promiseId" required className={field + " max-w-sm"}>
          {promiseIds.map((id) => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Pull request link</span>
        <input name="prUrl" type="url" required defaultValue={prUrl ?? ""} placeholder="https://github.com/owner/name/pull/1" className={field} />
      </label>
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Why an exception is justified</span>
        <textarea name="summary" required maxLength={2000} rows={3} className={field} />
      </label>
      <Button type="submit">Request exception</Button>
      <p className="text-xs text-muted-foreground">A person with approval rights sets the expiry when they grant it. Needs an API token with approvals:request.</p>
    </form>
  )
}

export function ApproverSessionForm({ csrf, action }: { csrf: string; action: (form: FormData) => Promise<void> }) {
  return (
    <form action={action} className="space-y-2" aria-label="Human session">
      <input type="hidden" name="csrf" value={csrf} />
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Human session token</span>
        <input name="token" type="password" autoComplete="off" required placeholder="dvs_…" className={field + " max-w-lg font-mono"} />
      </label>
      <Button type="submit" variant="secondary">Use this session</Button>
    </form>
  )
}

export function AuditTable({ events }: { events: AuditEvent[] }) {
  if (events.length === 0) return <p className="text-sm text-muted-foreground">No audit events.</p>
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-muted-foreground">
            {["#", "When", "Actor", "Action", "Subject", "Hash"].map((h) => <th key={h} className="py-1 pr-3 font-normal">{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.seq} className="border-t align-top">
              <td className="py-1 pr-3 font-mono text-xs">{e.seq}</td>
              <td className="py-1 pr-3 whitespace-nowrap">{formatTime(e.at)}</td>
              <td className="py-1 pr-3 font-mono text-xs break-all">{e.actorKind}:{e.actorId}</td>
              <td className="py-1 pr-3">{e.action}</td>
              <td className="py-1 pr-3 font-mono text-xs break-all">
                {e.subjectKind === "approval" ? <Link href={`/approvals/${e.subjectId}`} className="underline underline-offset-4">{e.subjectKind}:{e.subjectId}</Link> : `${e.subjectKind}:${e.subjectId}`}
              </td>
              <td className="py-1 font-mono text-xs" title={e.hash}>{e.hash.slice(0, 10)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
