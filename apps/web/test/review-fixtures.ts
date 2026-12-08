import type { Approval, AuditEvent, Finding } from "../lib/review/api"

/** Synthetic data only. */
export const FINDING_ID = "11111111-1111-4111-8111-111111111111"
export const APPROVAL_ID = "22222222-2222-4222-8222-222222222222"

export const finding = (over: Partial<Finding> = {}): Finding => ({
  id: FINDING_ID,
  repo: "acme/web",
  prRef: "acme/web#42",
  ref: null,
  headSha: null,
  reportedBy: "token:t-1",
  via: "action",
  severity: "block",
  verdict: "Changes the refund window",
  createdAt: "2026-11-02T10:15:30.000Z",
  matches: [
    {
      promiseId: "refund-window",
      promiseRev: 3,
      reasons: [{ kind: "literal", path: "src/refunds.ts", anchor: "REFUND_DAYS = 30", excerpt: "REFUND_DAYS = <n>" }],
    },
  ],
  impact: { mode: "counts", promises: [{ id: "refund-window", accounts: { inScope: 12 }, conflicting: { count: "<5" }, warnings: [] }] },
  approvalState: [{ id: APPROVAL_ID, status: "pending" }],
  ...over,
})

export const approval = (over: Partial<Approval> = {}): Approval => ({
  id: APPROVAL_ID,
  state: "pending",
  routedRole: "approver",
  decision: null,
  deciderRole: null,
  decidedAt: null,
  exceptionExpiresAt: null,
  exceptionActive: false,
  project: "web",
  promiseId: "refund-window",
  promiseRevision: 3,
  prUrl: "https://github.com/acme/web/pull/42",
  kind: "promise_change",
  summary: "Extend the refund window to 45 days",
  sourceCitation: "Terms v7 section 4",
  impactCounts: { inScope: 12, withContractTerms: "<5", withCommitments: 0 },
  proposedChange: { value: { days: 45 }, owner: "support" },
  groupId: null,
  requiredDecisions: 1,
  expiresAt: "2026-11-09T10:15:30.000Z",
  requestedAt: "2026-11-02T10:15:30.000Z",
  decisions: [],
  ...over,
})

export const auditEvent = (seq: number, over: Partial<AuditEvent> = {}): AuditEvent => ({
  orgId: "org",
  seq: String(seq),
  at: "2026-11-02T10:15:30.000Z",
  actorKind: "user",
  actorId: "u-1",
  action: "approval.decided",
  subjectKind: "approval",
  subjectId: APPROVAL_ID,
  data: {},
  prevHash: null,
  hash: "a".repeat(64),
  ...over,
})
