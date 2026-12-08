import { describe, expect, it } from "vitest"
import { loginFormToken, loginFormTokenValid, loginNonceCookie, loginNonceOptions, newLoginNonce } from "../lib/login-csrf"

const secret = "s".repeat(40)

describe("login form CSRF", () => {
  it("accepts the token derived from the nonce cookie and the server secret", () => {
    const nonce = newLoginNonce()
    expect(loginFormTokenValid(nonce, loginFormToken(nonce, secret), secret)).toBe(true)
  })
  it("rejects a missing nonce, a missing or altered token, another nonce and another secret", () => {
    const nonce = newLoginNonce()
    const token = loginFormToken(nonce, secret)
    expect(loginFormTokenValid(undefined, token, secret)).toBe(false)
    expect(loginFormTokenValid("", token, secret)).toBe(false)
    expect(loginFormTokenValid(nonce, undefined, secret)).toBe(false)
    expect(loginFormTokenValid(nonce, null, secret)).toBe(false)
    expect(loginFormTokenValid(nonce, token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"), secret)).toBe(false)
    expect(loginFormTokenValid(nonce, "", secret)).toBe(false)
    expect(loginFormTokenValid(newLoginNonce(), token, secret)).toBe(false)
    expect(loginFormTokenValid(nonce, token, "t".repeat(40))).toBe(false)
  })
  it("never repeats a nonce and does not expose it in the form token", () => {
    const a = newLoginNonce()
    expect(a).not.toBe(newLoginNonce())
    expect(loginFormToken(a, secret)).not.toContain(a)
  })
  it("keeps the nonce in an httpOnly, SameSite=Strict cookie", () => {
    expect(loginNonceOptions(true)).toMatchObject({ httpOnly: true, secure: true, sameSite: "strict", path: "/" })
    expect(loginNonceCookie(true).startsWith("__Host-")).toBe(true)
  })
})
