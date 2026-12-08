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
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
const p = (id: string) => ({ id, promise: "x", source: "s", severity: "info" })

describe("api client", () => {
  it("follows cursors to the end and sends the bearer token", async () => {
    const { client, calls } = mock([
      json({ items: [p("a")], nextCursor: "YQ" }),
      json({ items: [p("b")], nextCursor: null }),
    ])
    expect((await client.listPromises()).map((x) => x.id)).toEqual(["a", "b"])
    expect(calls[0]!.url).toBe("http://s:3000/v1/orgs/acme/projects/web/promises?limit=500")
    expect(calls[1]!.url).toContain("&cursor=YQ")
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer dvn_secret")
    expect(calls[0]!.init.cache).toBe("no-store")
  })

  it("encodes the promise id in the path", async () => {
    const { client, calls } = mock([json(p("a b"))])
    await client.getPromise("a b/../x")
    expect(calls[0]!.url).toContain("/promises/a%20b%2F..%2Fx")
  })

  it("turns a problem+json body into an ApiError", async () => {
    const { client } = mock([json({ type: "about:blank", title: "Forbidden", status: 403, code: "insufficient_scope", detail: "Bearer token lacks the required scope" }, 403)])
    const e = await client.listTokens().catch((x) => x)
    expect(e).toBeInstanceOf(ApiError)
    expect(e).toMatchObject({ status: 403, code: "insufficient_scope", detail: "Bearer token lacks the required scope", title: "Forbidden" })
  })

  it("flags 401 as unauthorised", async () => {
    const { client } = mock([json({ code: "invalid_token", detail: "bad" }, 401)])
    expect((await client.listPromises().catch((x) => x)).unauthorised).toBe(true)
  })

  it("copes with a non-JSON error body", async () => {
    const { client } = mock([new Response("<html>bad gateway</html>", { status: 502 })])
    expect(await client.listPromises().catch((x) => x)).toMatchObject({ status: 502, code: "http_error" })
  })

  it("reports an unreachable server as status 0", async () => {
    const { client } = mock([new Error("ECONNREFUSED")])
    expect(await client.listPromises().catch((x) => x)).toMatchObject({ status: 0, code: "unreachable" })
  })

  it("refuses a server with a newer format", async () => {
    const { client } = mock([json({ items: [], nextCursor: null }, 200, { "x-divina-format": "1" })])
    expect(await client.listPromises().catch((x) => x)).toMatchObject({ code: "unsupported_format" })
  })

  it("creates tokens with an idempotency key and revokes by id", async () => {
    const item = { id: "i", name: "n" }
    const { client, calls } = mock([json({ token: "dvn_new", item }, 201), json({ item })])
    const input = { name: "n", kind: "ci" as const, scopes: ["promises:read"], project: "web", expiresInDays: 7 }
    expect((await client.createToken(input, "key-1")).token).toBe("dvn_new")
    expect(calls[0]!.init.method).toBe("POST")
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1")
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual(input)
    await client.revokeToken("i")
    expect(calls[1]!.init.method).toBe("DELETE")
    expect(calls[1]!.url).toBe("http://s:3000/v1/orgs/acme/tokens/i")
  })

  it("signs in with a token, rotates and ends a session through the auth routes", async () => {
    const issued = { session: "dvs_x", id: "s1", expiresAt: "2030-01-01T00:00:00.000Z", user: { id: "u", role: "admin" } }
    const { client, calls } = mock([json(issued, 201), json({ ...issued, session: "dvs_y" }), json({ revoked: true })])
    expect(await client.tokenSignIn("203.0.113.5")).toEqual(issued)
    expect(calls[0]!.url).toBe("http://s:3000/v1/orgs/acme/auth/token-signin")
    expect(calls[0]!.init.method).toBe("POST")
    expect((calls[0]!.init.headers as Record<string, string>)["x-forwarded-for"]).toBe("203.0.113.5")
    expect((await client.rotateSession()).session).toBe("dvs_y")
    expect(calls[1]!.url).toBe("http://s:3000/v1/orgs/acme/auth/session/rotate")
    await client.logout()
    expect(calls[2]!.url).toBe("http://s:3000/v1/orgs/acme/auth/logout")
    expect(calls[2]!.init.method).toBe("POST")
  })
})
