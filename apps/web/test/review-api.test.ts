import { describe, expect, it } from "vitest"
import { ApiError } from "../lib/api"
import { createReviewClient, parseAudit } from "../lib/review/api"
import { auditEvent, finding } from "./review-fixtures"

type Call = { url: string; init: RequestInit }
function mock(responses: (Response | Error)[]) {
  const calls: Call[] = []
  const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    const r = responses.shift()!
    if (r instanceof Error) throw r
    return r
  }) as typeof fetch
  return { calls, client: createReviewClient({ baseUrl: "http://s:3000", org: "acme", project: "web", token: "dvn_x", fetch: fetchMock }) }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const headers = (c: Call) => c.init.headers as Record<string, string>

describe("review client: findings", () => {
  it("sends filters with the server's parameter names and the bearer", async () => {
    const { client, calls } = mock([json({ items: [finding()], nextCursor: null })])
    await client.listFindings({ severity: "block", repo: "acme/web", promise: "refund-window", prRef: "acme/web#1", cursor: "abc" })
    const u = new URL(calls[0]!.url)
    expect(u.pathname).toBe("/v1/orgs/acme/projects/web/findings")
    expect(Object.fromEntries(u.searchParams)).toEqual({
      limit: "50", severity: "block", repo: "acme/web", promise: "refund-window", pr_ref: "acme/web#1", cursor: "abc",
    })
    expect(headers(calls[0]!).authorization).toBe("Bearer dvn_x")
    expect(calls[0]!.init.cache).toBe("no-store")
  })

  it("encodes the finding id and maps problem+json to ApiError", async () => {
    const { client, calls } = mock([json({ code: "finding_not_found", detail: "Finding not found" }, 404)])
    const e = await client.getFinding("a/b").catch((x) => x)
    expect(calls[0]!.url).toContain("/findings/a%2Fb")
    expect(e).toBeInstanceOf(ApiError)
    expect(e).toMatchObject({ status: 404, code: "finding_not_found" })
  })

  it("reports an unreachable server", async () => {
    const { client } = mock([new Error("ECONNREFUSED")])
    expect(await client.listFindings().catch((x) => x)).toMatchObject({ status: 0, code: "unreachable" })
  })
})

describe("review client: approvals", () => {
  it("lists every kind by default so repository edits show", async () => {
    const { client, calls } = mock([json({ items: [], nextCursor: null })])
    await client.listApprovals({ status: "pending" })
    expect(new URL(calls[0]!.url).searchParams.get("kind")).toBe("all")
    expect(new URL(calls[0]!.url).searchParams.get("status")).toBe("pending")
  })

  it("posts a decision with the idempotency key and only valid keys", async () => {
    const { client, calls } = mock([json({ id: "i", state: "approved" }), json({ id: "i", state: "rejected" })])
    await client.decide("id1", { decision: "reject", note: "no" }, "key-1")
    expect(calls[0]!.url).toBe("http://s:3000/v1/orgs/acme/approvals/id1/decision")
    expect(calls[0]!.init.method).toBe("POST")
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ decision: "reject", note: "no" })
    expect(headers(calls[0]!)["idempotency-key"]).toBe("key-1")
    await client.decide("id1", { decision: "reject", note: "no" }, "bad key with spaces")
    expect(headers(calls[1]!)["idempotency-key"]).toBeUndefined()
  })

  it("surfaces a stale or closed approval as the server's problem", async () => {
    const { client } = mock([json({ code: "approval_stale", detail: "Promise changed after the request" }, 409)])
    expect(await client.decide("i", { decision: "reject", note: "n" }).catch((x) => x)).toMatchObject({ status: 409, code: "approval_stale" })
  })

  it("requests an exception as kind=exception", async () => {
    const { client, calls } = mock([json({ id: "i", state: "pending" }, 202)])
    await client.requestException({ promiseId: "refund-window", summary: "s", prUrl: "https://github.com/acme/web/pull/1" })
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ kind: "exception", promiseId: "refund-window" })
    expect(calls[0]!.url).toBe("http://s:3000/v1/orgs/acme/approvals")
  })
})

describe("audit", () => {
  it("parses NDJSON and skips blank or malformed lines", () => {
    const text = [JSON.stringify(auditEvent(1)), "", "not json", JSON.stringify({ ...auditEvent(2), seq: 2 })].join("\n")
    expect(parseAudit(text).map((e) => e.seq)).toEqual(["1", "2"])
  })

  it("keeps the latest events and says it truncated", async () => {
    const body = [1, 2, 3, 4].map((n) => JSON.stringify(auditEvent(n))).join("\n")
    const { client, calls } = mock([new Response(body, { status: 200 })])
    const r = await client.listAudit(2)
    expect(r.events.map((e) => e.seq)).toEqual(["3", "4"])
    expect(r.truncated).toBe(true)
    expect(calls[0]!.url).toBe("http://s:3000/v1/orgs/acme/audit?format=ndjson")
  })

  it("reads chain verification", async () => {
    const { client } = mock([json({ valid: false })])
    expect(await client.verifyAudit()).toEqual({ valid: false })
  })
})
