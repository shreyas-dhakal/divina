import { ApiError } from "../api"

/** Types and a small client for the findings, approvals, exceptions and audit endpoints. Server-side only. */

export type FindingSeverity = "ok" | "info" | "review" | "block"
export interface FindingReason {
  kind: "file" | "symbol" | "key" | "literal"
  path: string
  anchor: string
  /** Short redacted detector context. Only shown when the server sends it. */
  excerpt?: string
}
export interface FindingMatch {
  promiseId: string
  promiseRev: number
  reasons: FindingReason[]
}
/** A count the server may suppress below its floor (then it is not a plain number). */
export type PublicCount = number | string | null
export type FindingImpact =
  | { mode: "link-only"; url: string }
  | {
      mode: "counts"
      promises: { id: string; accounts: { inScope: PublicCount }; conflicting: { count: PublicCount }; warnings: string[] }[]
    }
export interface Finding {
  id: string
  repo: string | null
  prRef: string | null
  ref: string | null
  headSha: string | null
  reportedBy: string
  via: "action" | "agent" | "cli"
  severity: FindingSeverity
  verdict: string | null
  createdAt: string
  matches: FindingMatch[]
  impact?: FindingImpact | null
  approvalState: { id: string; status: ApprovalState }[]
}
export interface FindingFilters {
  repo?: string
  prRef?: string
  ref?: string
  severity?: FindingSeverity
  promise?: string
  cursor?: string
  limit?: number
}

export type ApprovalState = "pending" | "approved" | "rejected" | "withdrawn" | "expired"
export type ApprovalKind = "promise_change" | "exception" | "repo_edit"
export type DecisionOutcome = "approve" | "reject" | "exception"
export interface ApprovalDecision {
  decision: DecisionOutcome
  note: string
  source: string | null
  deciderRole: string
  decidedAt: string
  exceptionExpiresAt: string | null
}
export interface Approval {
  id: string
  state: ApprovalState
  routedRole: "admin" | "approver"
  decision: DecisionOutcome | null
  deciderRole: string | null
  decidedAt: string | null
  exceptionExpiresAt: string | null
  exceptionActive: boolean
  project: string
  promiseId: string
  promiseRevision: number
  prUrl: string | null
  kind: ApprovalKind
  summary: string
  sourceCitation: string
  impactCounts: { inScope: PublicCount; withContractTerms: PublicCount; withCommitments: PublicCount } | null
  proposedChange: Record<string, unknown> | null
  groupId: string | null
  requiredDecisions: number
  expiresAt: string
  requestedAt: string
  /** Present on the single-approval read only. */
  decisions?: ApprovalDecision[]
}
export interface ApprovalFilters {
  status?: ApprovalState
  kind?: ApprovalKind | "all"
  cursor?: string
}
export interface DecisionInput {
  decision: DecisionOutcome
  note: string
  source?: string
  expiresAt?: string
}
export interface ExceptionRequestInput {
  project?: string
  promiseId: string
  findingId?: string
  summary: string
  prUrl: string
}
export interface ApprovalStatus {
  id: string
  state: ApprovalState
  exceptionExpiresAt: string | null
  exceptionActive: boolean
}
export interface AuditEvent {
  orgId: string
  seq: string
  at: string
  actorKind: string
  actorId: string
  action: string
  subjectKind: string
  subjectId: string
  data: unknown
  prevHash: string | null
  hash: string
}

export interface ReviewClientOptions {
  baseUrl: string
  org: string
  project: string
  /** An API token (`dvn_…`) for findings and approval requests, or a human session (`dvs_…`) for decisions and audit. */
  token: string
  fetch?: typeof fetch
  timeoutMs?: number
}

export function createReviewClient(o: ReviewClientOptions) {
  const doFetch = o.fetch ?? fetch
  const org = encodeURIComponent(o.org)
  const project = encodeURIComponent(o.project)

  async function raw(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<string> {
    let res: Response
    try {
      res = await doFetch(`${o.baseUrl}${path}`, {
        ...init,
        cache: "no-store",
        signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
        headers: { accept: "application/json", authorization: `Bearer ${o.token}`, ...init.headers },
      })
    } catch (e) {
      throw new ApiError(0, "unreachable", `Cannot reach the Divina server: ${(e as Error).message}`)
    }
    const text = await res.text()
    if (!res.ok) {
      let p: Record<string, unknown> = {}
      try {
        const body: unknown = JSON.parse(text)
        if (typeof body === "object" && body !== null) p = body as Record<string, unknown>
      } catch {
        // not problem+json
      }
      throw new ApiError(
        res.status,
        typeof p.code === "string" ? p.code : "http_error",
        typeof p.detail === "string" ? p.detail : `The server answered ${res.status}`,
        typeof p.title === "string" ? p.title : undefined,
      )
    }
    return text
  }
  async function json<T>(path: string, init?: RequestInit & { headers?: Record<string, string> }): Promise<T> {
    const text = await raw(path, init)
    try {
      return JSON.parse(text) as T
    } catch {
      throw new ApiError(502, "bad_response", "The server returned a body that is not JSON")
    }
  }
  const post = (path: string, body: unknown, key?: string) =>
    json<ApprovalStatus>(path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...(key && /^[!-~]{1,128}$/.test(key) ? { "idempotency-key": key } : {}) },
    })

  const findings = `/v1/orgs/${org}/projects/${project}/findings`
  const approvals = `/v1/orgs/${org}/approvals`
  return {
    listFindings(f: FindingFilters = {}) {
      const qs = new URLSearchParams()
      qs.set("limit", String(f.limit ?? 50))
      if (f.repo) qs.set("repo", f.repo)
      if (f.prRef) qs.set("pr_ref", f.prRef)
      if (f.ref) qs.set("ref", f.ref)
      if (f.severity) qs.set("severity", f.severity)
      if (f.promise) qs.set("promise", f.promise)
      if (f.cursor) qs.set("cursor", f.cursor)
      return json<{ items: Finding[]; nextCursor: string | null }>(`${findings}?${qs}`)
    },
    getFinding: (id: string) => json<Finding>(`${findings}/${encodeURIComponent(id)}`),
    /** Human session. `kind=all` includes repo edits; the server's default omits them. */
    listApprovals(f: ApprovalFilters = {}) {
      const qs = new URLSearchParams()
      qs.set("kind", f.kind ?? "all")
      if (f.status) qs.set("status", f.status)
      if (f.cursor) qs.set("cursor", f.cursor)
      return json<{ items: Approval[]; nextCursor: string | null }>(`${approvals}?${qs}`)
    },
    getApproval: (id: string) => json<Approval>(`${approvals}/${encodeURIComponent(id)}`),
    /** Human session. Same key and same body replay safely. */
    decide: (id: string, input: DecisionInput, key?: string) => post(`${approvals}/${encodeURIComponent(id)}/decision`, input, key),
    /** API token with `approvals:request`. Creates a pending exception approval. */
    requestException: (input: ExceptionRequestInput, key?: string) => post(approvals, { kind: "exception", ...input }, key),
    /** Human administrator session. Newline-delimited JSON, oldest first. */
    async listAudit(limit = 500): Promise<{ events: AuditEvent[]; truncated: boolean }> {
      const text = await raw(`/v1/orgs/${org}/audit?format=ndjson`, { headers: { accept: "application/x-ndjson" } })
      const all = parseAudit(text)
      return all.length > limit ? { events: all.slice(-limit), truncated: true } : { events: all, truncated: false }
    },
    verifyAudit: () => json<{ valid: boolean }>(`/v1/orgs/${org}/audit/verify`),
  }
}
export type ReviewClient = ReturnType<typeof createReviewClient>

/** Parse the server's NDJSON audit export. Malformed lines are skipped, never thrown. */
export function parseAudit(text: string): AuditEvent[] {
  const out: AuditEvent[] = []
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as AuditEvent
      if (typeof e.seq === "string" || typeof e.seq === "number") out.push({ ...e, seq: String(e.seq) })
    } catch {
      // skip
    }
  }
  return out
}
