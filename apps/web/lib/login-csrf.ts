import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

/**
 * CSRF protection for the sign-in form, which has no session yet. Double-submit with a keyed
 * hash: `/login` sets an httpOnly nonce cookie (see proxy.ts) and the form carries
 * HMAC(secret, nonce). An attacker's page can neither read the victim's cookie nor compute the
 * HMAC without the server secret, so a cross-site post cannot sign the victim in as the attacker.
 */
export const LOGIN_NONCE_MAX_AGE_S = 60 * 60

export function loginNonceCookie(secure: boolean): string {
  return secure ? "__Host-divina_login" : "divina_login"
}

export function newLoginNonce(): string {
  return randomBytes(24).toString("base64url")
}

export function loginFormToken(nonce: string, secret: string): string {
  return createHmac("sha256", secret).update(`divina-login-csrf-v1:${nonce}`).digest("base64url")
}

export function loginFormTokenValid(nonce: string | undefined, submitted: unknown, secret: string): boolean {
  if (!nonce || typeof submitted !== "string") return false
  const a = Buffer.from(loginFormToken(nonce, secret))
  const b = Buffer.from(submitted)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function loginNonceOptions(secure: boolean) {
  return { httpOnly: true, secure, sameSite: "strict" as const, path: "/", maxAge: LOGIN_NONCE_MAX_AGE_S }
}
