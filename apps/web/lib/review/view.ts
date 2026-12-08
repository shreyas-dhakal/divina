import type { Approval, ApprovalKind, ApprovalState, DecisionInput, FindingFilters, FindingSeverity } from "./api"

export const SEVERITIES: FindingSeverity[] = ["block", "review", "info", "ok"]
export const APPROVAL_STATES: ApprovalState[] = ["pending", "approved", "rejected", "withdrawn", "expired"]
export const APPROVAL_KINDS: (ApprovalKind | "all")[] = ["all", "promise_change", "exception", "repo_edit"]

export const KIND_LABEL: Record<ApprovalKind, string> = {
  promise_change: "Promise change",
  exception: "Exception",
  repo_edit: "Repository edit",
}
/** The prefix a "request changes" decision puts on its note. The server has no separate state for it. */
export const CHANGES_PREFIX = "Changes requested: "

export const isSeverity = (v: unknown): v is FindingSeverity => SEVERITIES.includes(v as FindingSeverity)
export const isApprovalState = (v: unknown): v is ApprovalState => APPROVAL_STATES.includes(v as ApprovalState)
export const isApprovalKind = (v: unknown): v is ApprovalKind | "all" => APPROVAL_KINDS.includes(v as ApprovalKind)

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SLUG = /^[a-z0-9][a-z0-9._-]*$/i

type Raw = Record<string, string | string[] | undefined>
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined

/** Read finding filters from a query string. Invalid values are dropped, never forwarded to the server. */
export function findingFilters(q: Raw): FindingFilters {
  const f: FindingFilters = {}
  const severity = one(q.severity)
  if (isSeverity(severity)) f.severity = severity
  const repo = one(q.repo)
  if (repo && REPO.test(repo)) f.repo = repo
  const promise = one(q.promise)
  if (promise && SLUG.test(promise) && promise.length <= 128) f.promise = promise
  const prRef = one(q.pr_ref)
  if (prRef && prRef.length <= 280) f.prRef = prRef
  const cursor = one(q.cursor)
  if (cursor && /^[A-Za-z0-9_-]{1,48}$/.test(cursor)) f.cursor = cursor
  return f
}

/** Build a link that keeps the active filters. */
export function withParams(base: string, params: Record<string, string | undefined>): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v) p.set(k, v)
  const s = p.toString()
  return s ? `${base}?${s}` : base
}

export type ExceptionView =
  | { state: "none" }
  | { state: "requested" }
  | { state: "active"; expiresAt: string; remainingMs: number }
  | { state: "expired"; expiresAt: string }

/** What an exception approval means right now. Judged from the server's own flags first, the clock only for the countdown. */
export function exceptionView(a: Pick<Approval, "kind" | "state" | "decision" | "exceptionActive" | "exceptionExpiresAt">, now = Date.now()): ExceptionView {
  if (a.kind === "exception" && a.state === "pending") return { state: "requested" }
  if (a.decision === "exception" && a.exceptionExpiresAt) {
    const remainingMs = Date.parse(a.exceptionExpiresAt) - now
    if (a.exceptionActive && a.state === "approved" && remainingMs > 0) return { state: "active", expiresAt: a.exceptionExpiresAt, remainingMs }
    return { state: "expired", expiresAt: a.exceptionExpiresAt }
  }
  return { state: "none" }
}

export function describeRemaining(ms: number): string {
  if (ms <= 0) return "expired"
  const m = Math.floor(ms / 60_000)
  if (m < 60) return `${Math.max(m, 1)} min left`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h} h left`
  return `${Math.floor(h / 24)} days left`
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "-"
  const t = Date.parse(iso)
  return Number.isFinite(t) ? new Date(t).toISOString().replace("T", " ").replace(/:\d\d(\.\d+)?Z$/, " UTC") : iso
}

export type DecisionKind = "approve" | "reject" | "request_changes" | "exception"
export type DecisionParse = { ok: true; input: DecisionInput } | { ok: false; error: string }

/**
 * Turn the decision form into the server's request. The server has three outcomes: approve, reject, exception.
 * "Request changes" is sent as a rejection whose note starts with a fixed prefix, so history shows the intent.
 */
export function parseDecisionForm(form: FormData, kind: ApprovalKind, now = Date.now()): DecisionParse {
  const choice = String(form.get("decision") ?? "") as DecisionKind
  const note = String(form.get("note") ?? "").trim()
  if (!["approve", "reject", "request_changes", "exception"].includes(choice)) return { ok: false, error: "Choose a decision." }
  if (!note) return { ok: false, error: "A reason is required for every decision." }
  const text = choice === "request_changes" ? CHANGES_PREFIX + note : note
  if (text.length > 2000) return { ok: false, error: "The reason must be at most 2000 characters." }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return { ok: false, error: "The reason contains control characters." }
  if (choice === "reject" || choice === "request_changes") return { ok: true, input: { decision: "reject", note: text } }
  if (choice === "approve") {
    if (kind === "exception") return { ok: false, error: "An exception is granted with an expiry, not approved." }
    const source = String(form.get("source") ?? "").trim()
    if (!source) return { ok: false, error: "Cite the source for this approval." }
    if (source.length > 2000) return { ok: false, error: "The source must be at most 2000 characters." }
    return { ok: true, input: { decision: "approve", note: text, source } }
  }
  if (kind === "repo_edit") return { ok: false, error: "A repository edit can be approved or rejected, not excepted." }
  const raw = String(form.get("expires") ?? "").trim()
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.test(raw) ? new Date(`${raw}T23:59:59.000Z`) : null
  if (!date || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== raw) return { ok: false, error: "Choose an expiry date." }
  if (+date <= now) return { ok: false, error: "The expiry must be in the future." }
  if (+date > now + 365 * 86_400_000) return { ok: false, error: "The expiry must be within 365 days." }
  return { ok: true, input: { decision: "exception", note: text, expiresAt: date.toISOString() } }
}

export type ExceptionParse =
  | { ok: true; input: { promiseId: string; findingId?: string; summary: string; prUrl: string } }
  | { ok: false; error: string }

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export function parseExceptionForm(form: FormData): ExceptionParse {
  const promiseId = String(form.get("promiseId") ?? "").trim()
  const summary = String(form.get("summary") ?? "").trim()
  const prUrl = String(form.get("prUrl") ?? "").trim()
  const findingId = String(form.get("findingId") ?? "").trim()
  if (!SLUG.test(promiseId)) return { ok: false, error: "Choose the promise to except." }
  if (!summary || summary.length > 2000) return { ok: false, error: "Give a reason of 1 to 2000 characters." }
  let url: URL | null = null
  try {
    url = new URL(prUrl)
  } catch {
    // handled below
  }
  if (!url || url.protocol !== "https:" || url.search || url.hash || url.username || url.password || url.pathname === "/") {
    return { ok: false, error: "The pull request link must be https, with no query, fragment or credentials." }
  }
  if (findingId && !UUID.test(findingId)) return { ok: false, error: "The finding id is not valid." }
  return { ok: true, input: { promiseId, summary, prUrl, ...(findingId ? { findingId: findingId.toLowerCase() } : {}) } }
}

/** A human-session bearer from this server: `dvs_<org uuid>.<43 chars>`. */
export const HUMAN_SESSION = /^dvs_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/i

/** The fields a proposed change sets, as display strings. The current values are not on the approval, so no diff. */
export function proposedEntries(change: Record<string, unknown> | null): [string, string][] {
  if (!change) return []
  return Object.entries(change).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])
}

export function badgeVariantForState(s: ApprovalState): "default" | "secondary" | "destructive" | "outline" {
  return s === "rejected" || s === "expired" ? "destructive" : s === "approved" ? "secondary" : "outline"
}
