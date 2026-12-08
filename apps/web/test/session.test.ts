import { describe, expect, it } from "vitest"
import { readConfig } from "../lib/config"
import type { IssuedSession } from "../lib/api"
import { cookieName, cookieOptions, csrfValid, needsRotation, newSession, open, rotated, ROTATE_AFTER_MS, seal, SESSION_TTL_MS } from "../lib/session"
import { parseCreateForm, relativeTime } from "../lib/token-form"

const secret = "s".repeat(40)
const issued = (over: Partial<IssuedSession> = {}): IssuedSession => ({
  session: "dvs_11111111-1111-1111-1111-111111111111.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
  id: "33333333-3333-3333-3333-333333333333",
  expiresAt: new Date(Date.now() + 2 * SESSION_TTL_MS).toISOString(),
  user: { role: "admin" },
  ...over,
})

describe("sealed session", () => {
  it("round-trips and hides the server session bearer", () => {
    const i = issued()
    const s = newSession(i)
    const sealed = seal(s, secret)
    expect(sealed).not.toContain(i.session)
    expect(Buffer.from(sealed, "base64url").toString("latin1")).not.toContain("dvs_")
    expect(open(sealed, secret)).toEqual(s)
    expect(s).toMatchObject({ bearer: i.session, sid: i.id, admin: true })
  })
  it("never outlives the server's expiry or the web limit", () => {
    const now = 1_000_000
    expect(newSession(issued({ expiresAt: new Date(now + 60_000).toISOString() }), now).exp).toBe(now + 60_000)
    expect(newSession(issued({ expiresAt: new Date(now + 99 * SESSION_TTL_MS).toISOString() }), now).exp).toBe(now + SESSION_TTL_MS)
    expect(newSession(issued({ expiresAt: "garbage" }), now).exp).toBe(now)
    expect(newSession(issued({ user: { role: "editor" } })).admin).toBe(false)
  })
  it("rejects tampering, a wrong secret and expiry", () => {
    const sealed = seal(newSession(issued(), 1000), secret)
    const flipped = Buffer.from(sealed, "base64url")
    flipped[flipped.length - 1]! ^= 1
    expect(open(flipped.toString("base64url"), secret, 2000)).toBeNull()
    expect(open(sealed, "x".repeat(40), 2000)).toBeNull()
    expect(open(sealed, secret, 2000)).not.toBeNull()
    expect(open(sealed, secret, 1000 + SESSION_TTL_MS)).toBeNull()
    expect(open("garbage", secret)).toBeNull()
    expect(open(undefined, secret)).toBeNull()
  })
  it("rotation swaps the bearer and keeps the CSRF secret and expiry", () => {
    const s = newSession(issued(), 1000)
    expect(needsRotation(s, 1000 + ROTATE_AFTER_MS - 1)).toBe(false)
    expect(needsRotation(s, 1000 + ROTATE_AFTER_MS)).toBe(true)
    const next = rotated(s, "dvs_new", 5000)
    expect(next).toMatchObject({ bearer: "dvs_new", csrf: s.csrf, exp: s.exp, issuedAt: 5000 })
    expect(needsRotation(next, 5000)).toBe(false)
  })
  it("sets httpOnly, SameSite, Secure cookie options that expire with the session", () => {
    const s = { exp: 10_000 + 90_000 }
    expect(cookieOptions(true, s, 10_000)).toEqual({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 90 })
    expect(cookieOptions(false).secure).toBe(false)
    expect(cookieOptions(true, { exp: 0 }, 10_000).maxAge).toBe(1)
    expect(cookieName(true)).toBe("__Host-divina_session")
  })
  it("compares CSRF tokens strictly", () => {
    const s = newSession(issued())
    expect(csrfValid(s, s.csrf)).toBe(true)
    expect(csrfValid(s, s.csrf + "x")).toBe(false)
    expect(csrfValid(s, "")).toBe(false)
    expect(csrfValid(s, null)).toBe(false)
  })
})

describe("readConfig", () => {
  it("defaults to local with nothing set", () => {
    expect(readConfig({})).toMatchObject({ ok: true, config: { mode: "local" } })
  })
  it("uses the server when a URL is set, and lists what is missing", () => {
    const r = readConfig({ DIVINA_SERVER_URL: "http://127.0.0.1:3000" })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problems.join()).toMatch(/DIVINA_ORG.*DIVINA_PROJECT.*DIVINA_SESSION_SECRET/)
  })
  it("accepts a full server configuration and trims the URL", () => {
    const r = readConfig({ DIVINA_SERVER_URL: "http://h:1/", DIVINA_ORG: "acme", DIVINA_PROJECT: "web", DIVINA_SESSION_SECRET: secret })
    expect(r).toMatchObject({ ok: true, config: { mode: "server", serverUrl: "http://h:1", cookieSecure: false } })
  })
  it("trusts forwarded client addresses only when told to", () => {
    const env = { DIVINA_SERVER_URL: "http://h", DIVINA_ORG: "a", DIVINA_PROJECT: "w", DIVINA_SESSION_SECRET: secret }
    expect(readConfig(env)).toMatchObject({ config: { trustProxy: false } })
    expect(readConfig({ ...env, DIVINA_TRUST_PROXY: "true" })).toMatchObject({ config: { trustProxy: true } })
  })
  it("allows forcing local mode and rejects unknown modes", () => {
    expect(readConfig({ DIVINA_WEB_SOURCE: "local", DIVINA_SERVER_URL: "http://h" })).toMatchObject({ ok: true, config: { mode: "local" } })
    expect(readConfig({ DIVINA_WEB_SOURCE: "x" }).ok).toBe(false)
  })
  it("sets secure cookies in production unless overridden", () => {
    const env = { DIVINA_SERVER_URL: "http://h", DIVINA_ORG: "a", DIVINA_PROJECT: "w", DIVINA_SESSION_SECRET: secret }
    expect(readConfig({ ...env, NODE_ENV: "production" })).toMatchObject({ config: { cookieSecure: true } })
    expect(readConfig({ ...env, NODE_ENV: "production", DIVINA_COOKIE_SECURE: "false" })).toMatchObject({ config: { cookieSecure: false } })
  })
})

describe("token form", () => {
  const form = (o: Record<string, string | string[] | undefined>) => ({
    get: (k: string) => (Array.isArray(o[k]) ? o[k][0] : o[k]) ?? null,
    getAll: (k: string) => (o[k] === undefined ? [] : Array.isArray(o[k]) ? o[k] : [o[k]]),
  })
  it("accepts a valid form", () => {
    expect(parseCreateForm(form({ name: " ci ", kind: "ci", scopes: ["promises:read", "promises:read"], days: "7", project: "" }))).toEqual({
      ok: true,
      input: { name: "ci", kind: "ci", scopes: ["promises:read"], project: null, expiresInDays: 7 },
    })
  })
  it("rejects bad input", () => {
    for (const bad of [
      { kind: "ci", scopes: ["promises:read"], days: "7" },
      { name: "a", kind: "x", scopes: ["promises:read"], days: "7" },
      { name: "a", kind: "ci", scopes: [], days: "7" },
      { name: "a", kind: "ci", scopes: ["root"], days: "7" },
      { name: "a", kind: "ci", scopes: ["promises:read"], days: "0" },
      { name: "a", kind: "ci", scopes: ["promises:read"], days: "1.5" },
    ]) expect(parseCreateForm(form(bad)).ok).toBe(false)
  })
  it("formats relative times", () => {
    const now = Date.parse("2026-01-10T00:00:00Z")
    expect(relativeTime(null, now)).toBe("never")
    expect(relativeTime("2026-01-17T00:00:00Z", now)).toBe("in 7 d")
    expect(relativeTime("2026-01-09T22:00:00Z", now)).toBe("2 h ago")
  })
})
