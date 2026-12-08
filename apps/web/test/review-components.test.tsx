import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { AuditTable, DecisionForm, DecisionList, ExceptionRequestForm, ExceptionStatus, ProposedChange } from "../components/approvals/approval-bits"
import { FindingFilterBar, ImpactView, ReasonList } from "../components/findings/finding-bits"
import { APPROVAL_ID, approval, auditEvent, finding } from "./review-fixtures"

const NOW = Date.parse("2026-11-02T00:00:00Z")
const noop = async () => {}
const html = (el: React.ReactElement) => renderToStaticMarkup(el)

describe("approval components", () => {
  it("shows an active exception with its expiry and countdown", () => {
    const out = html(<ExceptionStatus now={NOW} approval={approval({ kind: "exception", state: "approved", decision: "exception", exceptionActive: true, exceptionExpiresAt: "2026-11-04T00:00:00.000Z" })} />)
    expect(out).toContain("exception active")
    expect(out).toContain("2026-11-04 00:00 UTC")
    expect(out).toContain("2 days left")
  })
  it("shows an expired exception and nothing for other kinds", () => {
    const out = html(<ExceptionStatus now={NOW} approval={approval({ kind: "exception", state: "expired", decision: "exception", exceptionExpiresAt: "2026-10-01T00:00:00.000Z" })} />)
    expect(out).toContain("exception expired")
    expect(html(<ExceptionStatus approval={approval()} />)).toBe("")
  })
  it("offers the right decisions per kind", () => {
    const form = (kind: "promise_change" | "exception" | "repo_edit") =>
      html(<DecisionForm approval={approval({ kind })} csrf="c" action={noop} idempotencyKey="k" />)
    const change = form("promise_change")
    expect(change).toContain(">Approve<")
    expect(change).toContain(">Request changes<")
    expect(change).toContain(">Reject<")
    expect(change).toContain('name="note"')
    expect(change).toContain('name="csrf"')
    const exception = form("exception")
    expect(exception).not.toContain(">Approve<")
    expect(exception).toContain("Grant exception")
    const edit = form("repo_edit")
    expect(edit).toContain(">Approve<")
    expect(edit).not.toContain("Grant exception")
    expect(edit).not.toContain('name="expires"')
  })
  it("renders decisions and the proposed change", () => {
    const out = html(<DecisionList decisions={[{ decision: "reject", note: "Changes requested: cite it", source: null, deciderRole: "approver", decidedAt: "2026-11-02T10:00:00.000Z", exceptionExpiresAt: null }]} />)
    expect(out).toContain("Changes requested: cite it")
    expect(html(<ProposedChange change={{ owner: "support", value: { days: 45 } }} />)).toContain("support")
    expect(html(<ProposedChange change={null} />)).toContain("No field changes")
  })
  it("escapes untrusted text", () => {
    const out = html(<DecisionList decisions={[{ decision: "approve", note: "<script>alert(1)</script>", source: "<img src=x>", deciderRole: "admin", decidedAt: "2026-11-02T10:00:00.000Z", exceptionExpiresAt: null }]} />)
    expect(out).not.toContain("<script>")
    expect(out).not.toContain("<img")
  })
  it("pre-fills the exception request and lists promises", () => {
    const out = html(<ExceptionRequestForm csrf="c" action={noop} idempotencyKey="k" promiseIds={["a", "b"]} findingId="f" prUrl="https://github.com/x/y/pull/1" returnTo="/findings/f" />)
    expect(out).toContain('value="https://github.com/x/y/pull/1"')
    expect(out).toContain('<option value="b">b</option>')
    expect(out).toContain('name="findingId"')
  })
  it("renders the audit table with approval links and short hashes", () => {
    const out = html(<AuditTable events={[auditEvent(7)]} />)
    expect(out).toContain(`/approvals/${APPROVAL_ID}`)
    expect(out).toContain("approval.decided")
    expect(out).toContain("aaaaaaaaaa")
    expect(html(<AuditTable events={[]} />)).toContain("No audit events")
  })
})

describe("finding components", () => {
  it("lists evidence and tolerates none", () => {
    const out = html(<ReasonList reasons={finding().matches[0]!.reasons} />)
    expect(out).toContain("src/refunds.ts")
    expect(out).toContain("REFUND_DAYS = &lt;n&gt;")
    expect(html(<ReasonList reasons={[]} />)).toContain("No evidence")
  })
  it("renders each impact mode", () => {
    expect(html(<ImpactView impact={finding().impact} />)).toContain("&lt;5")
    expect(html(<ImpactView impact={{ mode: "link-only", url: "/x" }} />)).toContain("link only")
    expect(html(<ImpactView impact={undefined} />)).toContain("cannot read impact")
    expect(html(<ImpactView impact={null} />)).toContain("No impact")
  })
  it("marks the active severity and keeps other filters in links", () => {
    const out = html(<FindingFilterBar active={{ severity: "block", repo: "acme/web" }} />)
    expect(out).toContain('aria-current="true"')
    expect(out).toContain("/findings?repo=acme%2Fweb")
  })
})
