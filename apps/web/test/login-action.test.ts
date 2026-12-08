import { beforeEach, describe, expect, it, vi } from "vitest"
import { loginFormToken } from "../lib/login-csrf"
import { newSession, seal } from "../lib/session"

const secret = "s".repeat(40)
const NONCE = "nonce-from-cookie"
const TOKEN = "dvn_11111111-1111-1111-1111-111111111111.22222222-2222-2222-2222-222222222222." + "A".repeat(43)
const jar = new Map<string, string>()
const sets: { name: string; value: string; options: Record<string, unknown> }[] = []
const incoming = new Map<string, string>()

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown>) => { jar.set(name, value); sets.push({ name, value, options }) },
    delete: (name: string) => { jar.delete(name) },
  }),
  headers: async () => ({ get: (name: string) => incoming.get(name) ?? null }),
}))
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { to }) },
}))
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }))

const form = (fields: Record<string, string>) => ({ get: (name: string) => fields[name] ?? null }) as unknown as FormData
const good = () => form({ token: TOKEN, loginToken: loginFormToken(NONCE, secret) })
const calls: { url: string; init: RequestInit }[] = []
let reply: () => Response

async function run(f: FormData) {
  const { login } = await import("../app/actions")
  try { return await login({}, f) } catch (e) { return { redirect: (e as { to: string }).to } }
}

beforeEach(async () => {
  vi.resetModules()
  jar.clear(); sets.length = 0; calls.length = 0; incoming.clear()
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("divina.web.signInLimiter")]
  vi.stubEnv("DIVINA_SERVER_URL", "http://server.test")
  vi.stubEnv("DIVINA_ORG", "acme")
  vi.stubEnv("DIVINA_PROJECT", "web")
  vi.stubEnv("DIVINA_SESSION_SECRET", secret)
  vi.stubEnv("DIVINA_COOKIE_SECURE", "true")
  vi.stubEnv("DIVINA_TRUST_PROXY", "")
  jar.set("__Host-divina_login", NONCE)
  reply = () => new Response(JSON.stringify({
    session: "dvs_11111111-1111-1111-1111-111111111111." + "B".repeat(43), id: "33333333-3333-3333-3333-333333333333",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(), user: { id: "u", role: "admin" },
  }), { status: 201, headers: { "content-type": "application/json" } })
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => { calls.push({ url: String(url), init }); return reply() })
})

describe("login action", () => {
  it("signs in: the token goes to the server once and only a sealed session cookie comes back", async () => {
    const result = await run(good())
    expect(result).toEqual({ redirect: "/promises" })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("http://server.test/v1/orgs/acme/auth/token-signin")
    expect(calls[0]!.init.method).toBe("POST")
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`)
    const session = sets.find((s) => s.name === "__Host-divina_session")!
    expect(session.options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" })
    expect(session.value).not.toContain(TOKEN)
    expect(session.value).not.toContain("dvs_")
    expect(Buffer.from(session.value, "base64url").toString("latin1")).not.toContain(TOKEN.slice(4, 20))
    expect(sets.find((s) => s.name === "__Host-divina_login")).toMatchObject({
      value: "", options: { secure: true, httpOnly: true, path: "/", maxAge: 0 },
    })
  })

  it("logs out an older session without rotating it and expires the secure cookie", async () => {
    const session = newSession(await reply().json(), Date.now() - 2 * 3600_000)
    jar.set("__Host-divina_session", seal(session, secret))
    reply = () => Response.json({ revoked: true })
    const { logout } = await import("../app/actions")
    await expect(logout(form({ csrf: session.csrf }))).rejects.toMatchObject({ to: "/login" })
    expect(calls.map((call) => call.url)).toEqual(["http://server.test/v1/orgs/acme/auth/logout"])
    expect(sets).toContainEqual({
      name: "__Host-divina_session", value: "",
      options: { secure: true, httpOnly: true, sameSite: "lax", path: "/", maxAge: 0 },
    })
  })

  it("refuses without calling the server when the CSRF token or nonce is missing or wrong", async () => {
    for (const f of [
      form({ token: TOKEN }),
      form({ token: TOKEN, loginToken: "forged" }),
      form({ token: TOKEN, loginToken: loginFormToken("another-nonce", secret) }),
    ]) expect(await run(f)).toMatchObject({ error: expect.stringContaining("Reload the page") })
    jar.delete("__Host-divina_login")
    expect(await run(good())).toMatchObject({ error: expect.stringContaining("Reload the page") })
    expect(calls).toHaveLength(0)
    expect(sets).toHaveLength(0)
  })

  it("rate limits attempts before the token is used, and a trusted proxy keys on the client", async () => {
    reply = () => new Response(JSON.stringify({ code: "invalid_token", detail: "Bearer token is missing, invalid, expired or revoked" }), { status: 401 })
    const outcomes = []
    for (let i = 0; i < 10; i++) outcomes.push(await run(good()))
    expect(calls).toHaveLength(8)
    expect(outcomes.slice(0, 8).every((o) => "error" in o && /did not accept/.test(o.error!))).toBe(true)
    expect(outcomes[8]).toMatchObject({ error: expect.stringMatching(/Too many sign-in attempts/) })
    expect(sets).toHaveLength(0)

    vi.resetModules()
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("divina.web.signInLimiter")]
    vi.stubEnv("DIVINA_TRUST_PROXY", "true")
    calls.length = 0
    incoming.set("x-forwarded-for", "203.0.113.7")
    for (let i = 0; i < 8; i++) await run(good())
    incoming.set("x-forwarded-for", "203.0.113.8")
    await run(good())
    expect(calls).toHaveLength(9) // a different client has its own budget
    expect((calls.at(-1)!.init.headers as Record<string, string>)["x-forwarded-for"]).toBe("203.0.113.8")
  })

  it("rejects a malformed token without calling the server, and reports server refusals without echoing the token", async () => {
    expect(await run(form({ token: "dvn_nope", loginToken: loginFormToken(NONCE, secret) }))).toMatchObject({ error: expect.stringContaining("does not look like") })
    expect(calls).toHaveLength(0)
    reply = () => new Response(JSON.stringify({ code: "project_forbidden", detail: "Token sign-in needs an organization-wide token" }), { status: 403 })
    const refused = (await run(good())) as { error: string }
    expect(refused.error).toContain("organization-wide")
    expect(refused.error).not.toContain(TOKEN)
    expect(sets).toHaveLength(0)
  })
})
