import { describe, expect, it } from "vitest"

import { parseConfigJson, parseCredentials, parseName, secretsOf } from "../lib/connector-form"
import { REDACTED, scrub } from "../lib/redact"

const form = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? null })

describe("config JSON", () => {
  it("accepts objects and treats blank as {}", () => {
    expect(parseConfigJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseConfigJson("  ")).toEqual({ ok: true, value: {} })
  })
  it("rejects bad JSON and non-objects", () => {
    expect(parseConfigJson("{nope")).toMatchObject({ ok: false })
    expect(parseConfigJson("[1]")).toMatchObject({ ok: false, error: expect.stringContaining("object") })
    expect(parseConfigJson("3")).toMatchObject({ ok: false })
  })
})

describe("name", () => {
  it("is trimmed and 1 to 80 characters", () => {
    expect(parseName("  Wiki ")).toEqual({ ok: true, name: "Wiki" })
    expect(parseName("")).toMatchObject({ ok: false })
    expect(parseName("x".repeat(81))).toMatchObject({ ok: false })
  })
})

describe("credentials", () => {
  it("needs the token, and the email for Zendesk", () => {
    expect(parseCredentials(form({}), "stripe")).toMatchObject({ ok: false })
    expect(parseCredentials(form({ token: "t-1234" }), "zendesk")).toMatchObject({ ok: false, error: expect.stringContaining("email") })
    expect(parseCredentials(form({ token: "t-1234", "extra.email": "a@b.co" }), "zendesk")).toEqual({
      ok: true,
      credentials: { token: "t-1234", extra: { email: "a@b.co" } },
    })
    expect(parseCredentials(form({ token: "sk_x" }), "stripe")).toEqual({ ok: true, credentials: { token: "sk_x" } })
  })
  it("sends nothing on edit unless they are replaced", () => {
    expect(parseCredentials(form({ token: "ignored" }), "stripe", false)).toEqual({ ok: true, credentials: undefined })
  })
  it("lists the secrets for scrubbing", () => {
    expect(secretsOf({ token: "a-token", extra: { email: "me@x.io" } })).toEqual(["a-token", "me@x.io"])
    expect(secretsOf(undefined)).toEqual([])
  })
})

describe("scrub", () => {
  it("removes every secret from a message, longest first", () => {
    const msg = "Upstream said: bad token sk_live_ABCDEF123456 for me@x.io (sk_live_ABCDEF123456)"
    const out = scrub(msg, ["sk_live_ABCDEF123456", "me@x.io"])
    expect(out).not.toContain("sk_live_ABCDEF123456")
    expect(out).not.toContain("me@x.io")
    expect(out).toContain(REDACTED)
    expect(scrub("token abcd1234efgh", ["abcd1234", "abcd1234efgh"])).toBe(`token ${REDACTED}`)
  })
  it("ignores very short secrets that would mangle the message", () => {
    expect(scrub("a b c", ["a"])).toBe("a b c")
  })
})
