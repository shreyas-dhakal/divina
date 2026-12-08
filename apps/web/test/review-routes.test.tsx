import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "../lib/api"
import type { ReviewClient } from "../lib/review/api"
import { APPROVAL_ID, approval, auditEvent, FINDING_ID, finding } from "./review-fixtures"

const state = vi.hoisted(() => ({ api: {} as Partial<ReviewClient>, human: null as Partial<ReviewClient> | null, problem: null as null | { title: string; detail: string } }))

vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`redirect:${to}`) },
  notFound: () => { throw new Error("not-found") },
}))
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }) }))
vi.mock("@/lib/review/server", async () => {
  const real = await vi.importActual<typeof import("../lib/review/server")>("../lib/review/server").catch(() => null)
  return {
    ...(real ?? {}),
    context: async () => state.problem
      ? { state: "problem", problem: state.problem }
      : { state: "ready", cfg: { org: "acme", project: "web", serverUrl: "http://s", cookieSecure: false, sessionSecret: "x".repeat(32), mode: "server" }, session: { token: "dvn_x", csrf: "csrf-1", admin: true, exp: Date.now() + 1e6 } },
    apiClient: () => state.api,
    humanClient: async () => state.human,
    load: async (title: string, fn: () => Promise<unknown>) => {
      try {
        return { state: "ok", data: await fn() }
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return { state: "not-found" }
        return { state: "problem", problem: { title, detail: (e as Error).message, code: (e as ApiError).code, status: (e as ApiError).status } }
      }
    },
  }
})
vi.mock("@/lib/api", async () => {
  const real = await vi.importActual<typeof import("../lib/api")>("../lib/api")
  return { ...real, createClient: () => ({ getPromise: async (id: string) => ({ id, promise: "Refunds are allowed for 30 days", source: "Terms v7", severity: "block", meta: { rev: 4 } }) }) }
})

const render = async (el: Promise<React.ReactElement> | React.ReactElement) => renderToStaticMarkup(await el)

beforeEach(() => {
  state.problem = null
  state.api = {}
  state.human = null
})

describe("findings routes", () => {
  it("lists findings and passes only valid filters to the server", async () => {
    const listFindings = vi.fn(async () => ({ items: [finding()], nextCursor: "next1" }))
    state.api = { listFindings }
    const { default: Page } = await import("../app/findings/page")
    const out = await render(Page({ searchParams: Promise.resolve({ severity: "block", repo: "bad repo", cursor: undefined }) }))
    expect(listFindings).toHaveBeenCalledWith({ severity: "block" })
    expect(out).toContain("acme/web#42")
    expect(out).toContain("Changes the refund window")
    expect(out).toContain(`/findings/${FINDING_ID}`)
    expect(out).toContain("cursor=next1")
  })
  it("shows an empty state and a server problem", async () => {
    state.api = { listFindings: async () => ({ items: [], nextCursor: null }) }
    const { default: Page } = await import("../app/findings/page")
    expect(await render(Page({ searchParams: Promise.resolve({}) }))).toContain("No findings match")
    state.api = { listFindings: async () => { throw new ApiError(403, "insufficient_scope", "Token lacks findings:read") } }
    const out = await render(Page({ searchParams: Promise.resolve({}) }))
    expect(out).toContain("Token lacks findings:read")
    expect(out).toContain('role="alert"')
  })
  it("keeps a pull request filter when paging through findings", async () => {
    state.api = { listFindings: async () => ({ items: [finding()], nextCursor: "next1" }) }
    const { default: Page } = await import("../app/findings/page")
    const out = await render(Page({ searchParams: Promise.resolve({ pr_ref: "acme/web#42" }) }))
    expect(out).toContain("/findings?pr_ref=acme%2Fweb%2342&amp;cursor=next1")
  })
  it("explains when the app has no server", async () => {
    state.problem = { title: "Needs a server", detail: "Findings and approvals live on the Divina server." }
    const { default: Page } = await import("../app/findings/page")
    expect(await render(Page({ searchParams: Promise.resolve({}) }))).toContain("Needs a server")
  })
  it("shows evidence, the linked promise, impact and approvals on the detail page", async () => {
    state.api = { getFinding: async () => finding() }
    const { default: Page } = await import("../app/findings/[id]/page")
    const out = await render(Page({ params: Promise.resolve({ id: FINDING_ID }), searchParams: Promise.resolve({ requested: APPROVAL_ID }) }))
    expect(out).toContain("Refunds are allowed for 30 days")
    expect(out).toContain("Current promise (revision 4)")
    expect(out).toContain("src/refunds.ts")
    expect(out).toContain("/promises/refund-window")
    expect(out).toContain(`/approvals/${APPROVAL_ID}`)
    expect(out).toContain("Exception requested")
    expect(out).toContain("Request an exception")
    expect(out).toContain('value="csrf-1"')
  })
  it("404s a malformed or unknown finding", async () => {
    const { default: Page } = await import("../app/findings/[id]/page")
    await expect(Page({ params: Promise.resolve({ id: "../x" }), searchParams: Promise.resolve({}) })).rejects.toThrow("not-found")
    state.api = { getFinding: async () => { throw new ApiError(404, "finding_not_found", "Finding not found") } }
    await expect(Page({ params: Promise.resolve({ id: FINDING_ID }), searchParams: Promise.resolve({}) })).rejects.toThrow("not-found")
  })
})

describe("approvals routes", () => {
  it("asks for a human session when there is none", async () => {
    const { default: Page } = await import("../app/approvals/page")
    const out = await render(Page({ searchParams: Promise.resolve({ error: "bad token" }) }))
    expect(out).toContain("A human session is needed")
    expect(out).toContain('name="token"')
    expect(out).toContain("bad token")
  })
  it("lists approvals of every kind with exception state", async () => {
    const listApprovals = vi.fn(async () => ({
      items: [
        approval(),
        approval({ id: "33333333-3333-4333-8333-333333333333", kind: "exception", state: "approved", decision: "exception", exceptionActive: true, exceptionExpiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }),
        approval({ id: "44444444-4444-4444-8444-444444444444", kind: "repo_edit" }),
      ],
      nextCursor: null,
    }))
    state.human = { listApprovals }
    const { default: Page } = await import("../app/approvals/page")
    const out = await render(Page({ searchParams: Promise.resolve({ status: "pending", kind: "nonsense" }) }))
    expect(listApprovals).toHaveBeenCalledWith({ status: "pending", kind: undefined, cursor: undefined })
    expect(out).toContain("Promise change")
    expect(out).toContain("Repository edit")
    expect(out).toContain("exception active")
  })
  it("shows the decision form on a pending approval and none on a closed one", async () => {
    state.human = { getApproval: async () => approval({ decisions: [{ decision: "reject", note: "earlier", source: null, deciderRole: "approver", decidedAt: "2026-11-02T10:00:00.000Z", exceptionExpiresAt: null }] }) }
    const { default: Page } = await import("../app/approvals/[id]/page")
    const open = await render(Page({ params: Promise.resolve({ id: APPROVAL_ID }), searchParams: Promise.resolve({}) }))
    expect(open).toContain("Extend the refund window to 45 days")
    expect(open).toContain("Terms v7 section 4")
    expect(open).toContain("earlier")
    expect(open).toContain(">Request changes<")
    state.human = { getApproval: async () => approval({ state: "approved", decision: "approve" }) }
    const closed = await render(Page({ params: Promise.resolve({ id: APPROVAL_ID }), searchParams: Promise.resolve({ decided: "1" }) }))
    expect(closed).not.toContain(">Reject<")
    expect(closed).toContain("cannot be decided")
    expect(closed).toContain("Decision recorded")
  })
  it("shows a repo-edit approval with its proposed edit", async () => {
    state.human = { getApproval: async () => approval({ kind: "repo_edit", proposedChange: { severity: "review" } }) }
    const { default: Page } = await import("../app/approvals/[id]/page")
    const out = await render(Page({ params: Promise.resolve({ id: APPROVAL_ID }), searchParams: Promise.resolve({}) }))
    expect(out).toContain("Proposed repository edit")
    expect(out).toContain("review")
  })
  it("renders the audit trail newest first with chain verification", async () => {
    state.human = {
      listAudit: async () => ({ events: [auditEvent(1), auditEvent(2, { action: "approval.requested" })], truncated: false }),
      verifyAudit: async () => ({ valid: true }),
    }
    const { default: Page } = await import("../app/approvals/audit/page")
    const out = await render(Page())
    expect(out).toContain("chain verified")
    expect(out.indexOf("approval.requested")).toBeLessThan(out.indexOf("approval.decided"))
  })
  it("reports a broken chain and a failed verification honestly", async () => {
    state.human = { listAudit: async () => ({ events: [], truncated: false }), verifyAudit: async () => ({ valid: false }) }
    const { default: Page } = await import("../app/approvals/audit/page")
    expect(await render(Page())).toContain("chain broken")
    state.human = { listAudit: async () => ({ events: [], truncated: false }), verifyAudit: async () => { throw new ApiError(403, "admin_required", "An administrator session is required") } }
    const out = await render(Page())
    expect(out).toContain("chain not verified")
    expect(out).not.toContain("chain verified")
  })
})
