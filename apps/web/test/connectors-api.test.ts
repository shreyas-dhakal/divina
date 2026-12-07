import { describe, expect, it } from "vitest"
import { ApiError, createClient } from "../lib/api"

type Call = { url: string; init: RequestInit }
function mock(responses: (Response | Error)[]) {
  const calls: Call[] = []
  const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    const r = responses.shift()!
    if (r instanceof Error) throw r
    return r
  }) as typeof fetch
  const client = createClient({ baseUrl: "http://s:3000", org: "acme", project: "web", token: "dvn_secret", fetch: fetchMock })
  return { calls, client }
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const base = "http://s:3000/v1/orgs/acme/projects/web/connectors"
const item = { id: "c1", type: "zendesk", kind: "tickets", name: "Z", config: {}, enabled: true, lastSyncAt: null, lastStatus: null, lastErrorCode: null, createdAt: "2026-01-01T00:00:00.000Z" }

describe("connector API client", () => {
  it("lists types and connectors with the bearer token", async () => {
    const { client, calls } = mock([json({ items: [{ id: "zendesk", kind: "tickets", displayName: "Zendesk" }] }), json({ items: [item] })])
    expect((await client.listConnectorTypes())[0]!.id).toBe("zendesk")
    expect((await client.listConnectors())[0]!.name).toBe("Z")
    expect(calls[0]!.url).toBe(`${base}/connector-types`)
    expect(calls[1]!.url).toBe(base)
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer dvn_secret")
  })

  it("creates with a JSON body and an idempotency key, and never puts credentials in the URL", async () => {
    const { client, calls } = mock([json(item, 201)])
    const input = { type: "zendesk", name: "Z", config: { subdomain: "acme" }, credentials: { token: "tok-123456", extra: { email: "a@b.co" } } }
    await client.createConnector(input, "key-1")
    expect(calls[0]!.init.method).toBe("POST")
    expect(calls[0]!.url).toBe(base)
    expect(calls[0]!.url).not.toContain("tok-123456")
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual(input)
    const h = calls[0]!.init.headers as Record<string, string>
    expect(h["idempotency-key"]).toBe("key-1")
    expect(h["content-type"]).toBe("application/json")
  })

  it("patches only the given fields and encodes the id", async () => {
    const { client, calls } = mock([json(item)])
    await client.updateConnector("a b", { enabled: false })
    expect(calls[0]!.init.method).toBe("PATCH")
    expect(calls[0]!.url).toBe(`${base}/a%20b`)
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ enabled: false })
  })

  it("accepts the 204 of a delete", async () => {
    const { client, calls } = mock([new Response(null, { status: 204 })])
    await expect(client.deleteConnector("c1")).resolves.toBeUndefined()
    expect(calls[0]!.init.method).toBe("DELETE")
  })

  it("still rejects an empty 200 for other calls", async () => {
    const { client } = mock([new Response(null, { status: 200 })])
    expect(await client.listConnectors().catch((e) => e)).toMatchObject({ code: "bad_response" })
  })

  it("returns both shapes of a check", async () => {
    const { client, calls } = mock([json({ ok: true }), json({ ok: false, code: "auth_failed" })])
    expect(await client.checkConnector("c1")).toEqual({ ok: true })
    expect(await client.checkConnector("c1")).toEqual({ ok: false, code: "auth_failed" })
    expect(calls[0]!.url).toBe(`${base}/c1/check`)
    expect(calls[0]!.init.method).toBe("POST")
  })

  it("lists runs with limit and cursor", async () => {
    const { client, calls } = mock([json({ items: [], nextCursor: null }), json({ items: [], nextCursor: null })])
    await client.listConnectorRuns("c1")
    await client.listConnectorRuns("c1", { limit: 1, cursor: "a+b" })
    expect(calls[0]!.url).toBe(`${base}/c1/runs`)
    expect(calls[1]!.url).toBe(`${base}/c1/runs?limit=1&cursor=a%2Bb`)
  })

  it("maps the three outcomes of a sync", async () => {
    const run = { id: "r1", status: "running", startedAt: "2026-01-01T00:00:00.000Z" }
    const { client, calls } = mock([
      json({ run }, 202),
      json({ skipped: "already_running" }),
      json({ type: "about:blank", title: "Conflict", status: 409, code: "connector_disabled", detail: "Connector is disabled" }, 409),
    ])
    expect(await client.syncConnector("c1")).toEqual({ started: true, run })
    expect(await client.syncConnector("c1")).toEqual({ started: false, skipped: "already_running" })
    const e = await client.syncConnector("c1").catch((x) => x)
    expect(e).toBeInstanceOf(ApiError)
    expect(e).toMatchObject({ status: 409, code: "connector_disabled" })
    expect(calls[0]!.url).toBe(`${base}/c1/sync`)
  })

  it("surfaces 403 and 503 problems with their codes", async () => {
    const { client } = mock([
      json({ code: "insufficient_scope", detail: "needs admin" }, 403),
      json({ code: "connector_encryption_unavailable", detail: "Connector credential encryption is not configured on this server" }, 503),
    ])
    expect(await client.listConnectors().catch((e) => e)).toMatchObject({ status: 403, code: "insufficient_scope" })
    expect(await client.checkConnector("c1").catch((e) => e)).toMatchObject({ status: 503, code: "connector_encryption_unavailable" })
  })
})
