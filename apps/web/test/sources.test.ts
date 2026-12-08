import { describe, expect, it } from "vitest"
import { createClient } from "../lib/api"
import {
  confidenceLabel, diffEdits, isActive, numericStats, parseCandidateFilter, parseProposed, parseSourceForm, sourcesApi, syncView,
} from "../lib/sources"

const form = (o: Record<string, string>) => ({ get: (k: string) => (k in o ? o[k] : null) })

function mock(responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = []
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return responses.shift()!
  }) as typeof fetch
  const client = createClient({ baseUrl: "http://s:3000", org: "acme", project: "web", token: "dvn_secret", fetch: f })
  return { calls, api: sourcesApi(client) }
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } })

describe("sources API", () => {
  it("lists sources and encodes ids", async () => {
    const { api, calls } = mock([json({ items: [{ id: "s1" }] }), json({ id: "a/b" })])
    expect((await api.listSources())[0]!.id).toBe("s1")
    await api.getSource("a/b")
    expect(calls[0]!.url).toBe("http://s:3000/v1/orgs/acme/projects/web/sources")
    expect(calls[1]!.url).toContain("/sources/a%2Fb")
  })

  it("sends extraction as a keyed POST with an empty object body", async () => {
    const { api, calls } = mock([json({ import: { id: "i1", status: "queued" }, reused: false }, 202)])
    await api.extract("s1", "key-1")
    expect(calls[0]!.init.method).toBe("POST")
    expect(calls[0]!.init.body).toBe("{}")
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1")
  })

  it("drops a malformed idempotency key instead of sending it", async () => {
    const { api, calls } = mock([json({ candidate: {}, replay: false })])
    await api.rejectCandidate("c1", "not a promise", "bad key with spaces")
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBeUndefined()
    expect(calls[0]!.init.body).toBe('{"reason":"not a promise"}')
  })

  it("asks for one candidate state and a limit", async () => {
    const { api, calls } = mock([json({ items: [], unconverted: [] })])
    await api.listCandidates("s1", "confirmed")
    expect(calls[0]!.url).toContain("/sources/s1/candidates?state=confirmed&limit=200")
  })

  it("surfaces the server problem on a refused extraction", async () => {
    const { api } = mock([json({ code: "extraction_unavailable", detail: "Document extraction is switched off" }, 503)])
    await expect(api.extract("s1")).rejects.toMatchObject({ status: 503, code: "extraction_unavailable" })
  })
})

describe("sync status", () => {
  it("covers never, active, ready, stale and failed", () => {
    expect(syncView(null).state).toBe("never")
    expect(syncView({ status: "queued" }).label).toBe("Queued")
    expect(syncView({ status: "running" }).state).toBe("running")
    expect(syncView({ status: "ready" }).label).toBe("Extracted")
    const imp = { sourceChangedSince: true } as never
    expect(syncView({ status: "ready" }, imp).state).toBe("stale")
    expect(syncView({ status: "failed" }, { errorCode: "interrupted" } as never)).toMatchObject({ state: "failed", detail: "interrupted" })
  })
  it("knows which imports are in flight", () => {
    expect(isActive({ status: "running" })).toBe(true)
    expect(isActive({ status: "ready" })).toBe(false)
    expect(isActive(null)).toBe(false)
  })
  it("keeps only numeric stats", () => {
    expect(numericStats({ candidates: 3, model: "x", nan: NaN, nested: { a: 1 } })).toEqual([["candidates", 3]])
  })
})

describe("candidate helpers", () => {
  it("sends only the fields that changed", () => {
    const proposed = { id: "refund-window", promise: "Refunds in 30 days", severity: "review", owner: "" }
    expect(diffEdits(proposed, form({ id: "refund-window", promise: "Refunds in 30 days", severity: "review", owner: "" }))).toEqual({})
    expect(diffEdits(proposed, form({ id: "refund-window", promise: "Refunds in 14 days ", severity: "block", owner: "ops" }))).toEqual({
      promise: "Refunds in 14 days", severity: "block", owner: "ops",
    })
  })
  it("removes an optional owner when the reviewer clears the field", () => {
    expect(diffEdits({ owner: "ops" }, form({ owner: "   " }))).toEqual({ owner: null })
  })
  it("treats unreadable hidden state as empty", () => {
    expect(parseProposed("{not json")).toEqual({})
    expect(parseProposed("[1]")).toEqual({})
    expect(parseProposed('{"id":"a"}')).toEqual({ id: "a" })
  })
  it("falls back to proposed for an unknown filter", () => {
    expect(parseCandidateFilter("all")).toBe("all")
    expect(parseCandidateFilter("junk")).toBe("proposed")
    expect(parseCandidateFilter(undefined)).toBe("proposed")
  })
  it("labels confidence and clamps it", () => {
    expect(confidenceLabel(0.91)).toBe("91% high")
    expect(confidenceLabel(0.6)).toBe("60% medium")
    expect(confidenceLabel(0.2)).toBe("20% low")
    expect(confidenceLabel(7)).toBe("100% high")
  })
})

describe("add-source form", () => {
  const ok = { title: "Terms 2026", kind: "terms", sensitivity: "internal", text: "We refund within 30 days." }
  it("accepts pasted text", () => {
    expect(parseSourceForm(form(ok))).toMatchObject({ ok: true, input: { title: "Terms 2026", text: "We refund within 30 days." } })
  })
  it("requires exactly one of text and url", () => {
    expect(parseSourceForm(form({ ...ok, text: "" }))).toMatchObject({ ok: false })
    expect(parseSourceForm(form({ ...ok, url: "https://example.com/t", sensitivity: "public" }))).toMatchObject({ ok: false })
  })
  it("only fetches public sources by URL", () => {
    expect(parseSourceForm(form({ ...ok, text: "", url: "https://example.com/t" }))).toMatchObject({ ok: false })
    expect(parseSourceForm(form({ ...ok, text: "", url: "https://example.com/t", sensitivity: "public" }))).toMatchObject({
      ok: true, input: { url: "https://example.com/t" },
    })
    expect(parseSourceForm(form({ ...ok, text: "", url: "file:///etc/passwd", sensitivity: "public" }))).toMatchObject({ ok: false })
  })
  it("rejects an insecure URL before sending it to the API", () => {
    expect(parseSourceForm(form({ ...ok, text: "", url: "http://example.com/t", sensitivity: "public" })).ok).toBe(false)
  })
  it("rejects a missing title, bad kind and bad sensitivity", () => {
    expect(parseSourceForm(form({ ...ok, title: " " })).ok).toBe(false)
    expect(parseSourceForm(form({ ...ok, kind: "novel" })).ok).toBe(false)
    expect(parseSourceForm(form({ ...ok, sensitivity: "secret" })).ok).toBe(false)
  })
})
