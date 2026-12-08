import { describe, expect, it } from "vitest"
import { clientKey, SignInLimiter } from "../lib/rate-limit"

describe("sign-in limiter", () => {
  it("counts every attempt and refuses after the limit, with a retry time", () => {
    const limiter = new SignInLimiter(3, 60_000)
    expect([1, 2, 3].map(() => limiter.attempt("a", 1000).ok)).toEqual([true, true, true])
    expect(limiter.attempt("a", 1000)).toEqual({ ok: false, retryAfterSeconds: 60 })
    expect(limiter.attempt("a", 31_000)).toEqual({ ok: false, retryAfterSeconds: 30 })
    expect(limiter.attempt("b", 1000).ok).toBe(true)
  })
  it("opens a new window after the old one ends", () => {
    const limiter = new SignInLimiter(1, 1000)
    expect(limiter.attempt("a", 0).ok).toBe(true)
    expect(limiter.attempt("a", 999).ok).toBe(false)
    expect(limiter.attempt("a", 1000).ok).toBe(true)
  })
  it("bounds its memory", () => {
    const limiter = new SignInLimiter(1, 1000, 2)
    limiter.attempt("a", 0)
    limiter.attempt("b", 0)
    expect(limiter.attempt("c", 0).ok).toBe(false)
    expect(limiter.attempt("c", 2000).ok).toBe(true)
  })
})

describe("client key", () => {
  const h = (values: Record<string, string>) => ({ get: (name: string) => values[name] ?? null })
  it("ignores forwarded headers unless a proxy is trusted", () => {
    expect(clientKey(h({ "x-forwarded-for": "203.0.113.9" }), false)).toBe("shared")
  })
  it("uses the address the trusted proxy appended, not the first spoofable one", () => {
    expect(clientKey(h({ "x-forwarded-for": "1.1.1.1, 203.0.113.9" }), true)).toBe("203.0.113.9")
    expect(clientKey(h({ "x-forwarded-for": "not an address" }), true)).toBe("shared")
    expect(clientKey(h({}), true)).toBe("shared")
  })
})
