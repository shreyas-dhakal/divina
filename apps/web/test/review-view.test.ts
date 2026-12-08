import { describe, expect, it } from "vitest"
import {
  CHANGES_PREFIX, describeRemaining, exceptionView, findingFilters, formatTime, parseDecisionForm, parseExceptionForm, withParams,
} from "../lib/review/view"
import { approval } from "./review-fixtures"

const NOW = Date.parse("2026-11-02T00:00:00Z")
const form = (o: Record<string, string>) => {
  const f = new FormData()
  for (const [k, v] of Object.entries(o)) f.set(k, v)
  return f
}

describe("findingFilters", () => {
  it("keeps valid filters and drops invalid ones", () => {
    expect(findingFilters({ severity: "block", repo: "acme/web", promise: "refund-window", cursor: "abc_-1" })).toEqual({
      severity: "block", repo: "acme/web", promise: "refund-window", cursor: "abc_-1",
    })
    expect(findingFilters({ severity: "urgent", repo: "not a repo", promise: "../x", cursor: "a b" })).toEqual({})
    expect(findingFilters({ severity: ["info", "block"] })).toEqual({ severity: "info" })
  })
  it("builds links without empty params", () => {
    expect(withParams("/findings", { severity: "block", repo: undefined })).toBe("/findings?severity=block")
    expect(withParams("/findings", {})).toBe("/findings")
  })
})

describe("parseDecisionForm", () => {
  it("requires a reason for every decision", () => {
    for (const d of ["approve", "reject", "request_changes", "exception"]) {
      expect(parseDecisionForm(form({ decision: d, note: "  " }), "promise_change", NOW)).toEqual({ ok: false, error: "A reason is required for every decision." })
    }
  })
  it("approve needs a source and sends it", () => {
    expect(parseDecisionForm(form({ decision: "approve", note: "ok" }), "promise_change", NOW).ok).toBe(false)
    expect(parseDecisionForm(form({ decision: "approve", note: "ok", source: "Terms v7" }), "promise_change", NOW)).toEqual({
      ok: true, input: { decision: "approve", note: "ok", source: "Terms v7" },
    })
  })
  it("sends request-changes as a prefixed rejection", () => {
    expect(parseDecisionForm(form({ decision: "request_changes", note: "cite the clause" }), "promise_change", NOW)).toEqual({
      ok: true, input: { decision: "reject", note: `${CHANGES_PREFIX}cite the clause` },
    })
  })
  it("reject sends no source or expiry", () => {
    expect(parseDecisionForm(form({ decision: "reject", note: "no", source: "x", expires: "2027-01-01" }), "promise_change", NOW)).toEqual({
      ok: true, input: { decision: "reject", note: "no" },
    })
  })
  it("grants an exception only with a future expiry within 365 days", () => {
    const ok = parseDecisionForm(form({ decision: "exception", note: "n", expires: "2026-12-01" }), "exception", NOW)
    expect(ok).toEqual({ ok: true, input: { decision: "exception", note: "n", expiresAt: "2026-12-01T23:59:59.000Z" } })
    expect(parseDecisionForm(form({ decision: "exception", note: "n", expires: "2026-11-01" }), "exception", NOW)).toMatchObject({ ok: false })
    expect(parseDecisionForm(form({ decision: "exception", note: "n", expires: "2028-01-01" }), "exception", NOW)).toMatchObject({ ok: false })
    expect(parseDecisionForm(form({ decision: "exception", note: "n", expires: "2026-02-30" }), "exception", NOW)).toMatchObject({ ok: false })
    expect(parseDecisionForm(form({ decision: "exception", note: "n" }), "exception", NOW)).toMatchObject({ ok: false })
  })
  it("mirrors the server's kind rules", () => {
    expect(parseDecisionForm(form({ decision: "approve", note: "n", source: "s" }), "exception", NOW)).toMatchObject({ ok: false })
    expect(parseDecisionForm(form({ decision: "exception", note: "n", expires: "2026-12-01" }), "repo_edit", NOW)).toMatchObject({ ok: false })
    expect(parseDecisionForm(form({ decision: "approve", note: "n", source: "s" }), "repo_edit", NOW).ok).toBe(true)
  })
  it("rejects control characters and over-long notes", () => {
    expect(parseDecisionForm(form({ decision: "reject", note: "a\u0000b" }), "promise_change", NOW).ok).toBe(false)
    expect(parseDecisionForm(form({ decision: "reject", note: "x".repeat(2001) }), "promise_change", NOW).ok).toBe(false)
  })
})

describe("parseExceptionForm", () => {
  const good = { promiseId: "refund-window", summary: "Hotfix", prUrl: "https://github.com/acme/web/pull/42" }
  it("accepts a valid request", () => {
    expect(parseExceptionForm(form(good))).toEqual({ ok: true, input: good })
  })
  it("links the finding when given and rejects bad ones", () => {
    const id = "11111111-1111-4111-8111-111111111111"
    expect(parseExceptionForm(form({ ...good, findingId: id }))).toMatchObject({ ok: true, input: { findingId: id } })
    expect(parseExceptionForm(form({ ...good, findingId: "nope" }))).toMatchObject({ ok: false })
  })
  it("rejects unsafe pull request links", () => {
    for (const prUrl of ["http://github.com/a/b/pull/1", "https://u:p@github.com/a/b/pull/1", "https://github.com/a/b/pull/1?x=1", "https://github.com/a/b/pull/1#c", "https://github.com/", "javascript:alert(1)"]) {
      expect(parseExceptionForm(form({ ...good, prUrl })).ok).toBe(false)
    }
  })
})

describe("exceptionView", () => {
  const base = { kind: "exception" as const, state: "approved" as const, decision: "exception" as const }
  it("shows an exception granted on a promise change", () => {
    expect(exceptionView(approval({ ...base, kind: "promise_change", exceptionActive: true, exceptionExpiresAt: "2026-11-03T00:00:00.000Z" }), NOW)).toMatchObject({ state: "active" })
  })
  it("is not shown for other kinds", () => {
    expect(exceptionView(approval(), NOW)).toEqual({ state: "none" })
  })
  it("requested while pending", () => {
    expect(exceptionView(approval({ kind: "exception" }), NOW)).toEqual({ state: "requested" })
  })
  it("active with a countdown", () => {
    const exp = "2026-11-04T00:00:00.000Z"
    expect(exceptionView(approval({ ...base, exceptionActive: true, exceptionExpiresAt: exp }), NOW)).toMatchObject({ state: "active", remainingMs: 2 * 86_400_000 })
  })
  it("expired when the server says so or the clock passed", () => {
    expect(exceptionView(approval({ ...base, state: "expired", exceptionActive: false, exceptionExpiresAt: "2026-10-01T00:00:00.000Z" }), NOW)).toMatchObject({ state: "expired" })
    expect(exceptionView(approval({ ...base, exceptionActive: true, exceptionExpiresAt: "2026-10-01T00:00:00.000Z" }), NOW)).toMatchObject({ state: "expired" })
  })
  it("a rejected exception is not an exception", () => {
    expect(exceptionView(approval({ kind: "exception", state: "rejected", decision: "reject" }), NOW)).toEqual({ state: "none" })
  })
})

describe("formatting", () => {
  it("describes remaining time", () => {
    expect(describeRemaining(0)).toBe("expired")
    expect(describeRemaining(30 * 1000)).toBe("1 min left")
    expect(describeRemaining(5 * 3600_000)).toBe("5 h left")
    expect(describeRemaining(5 * 86_400_000)).toBe("5 days left")
  })
  it("formats UTC times and tolerates junk", () => {
    expect(formatTime("2026-11-02T10:15:30.000Z")).toBe("2026-11-02 10:15 UTC")
    expect(formatTime(null)).toBe("-")
    expect(formatTime("soon")).toBe("soon")
  })
})
