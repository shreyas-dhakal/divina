import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto"

/**
 * Interim web session. The user pastes an admin API token once; it is kept server-side in an
 * AES-256-GCM sealed, httpOnly cookie. The browser never sees the token in the clear.
 * Replace with OIDC/SSO sessions when design.md section 1.6 is built.
 */
export interface SessionData {
  token: string
  /** Per-session CSRF secret, echoed back in a hidden field by every mutating form. */
  csrf: string
  /** Whether the token could list API tokens at sign-in (admin scope). */
  admin: boolean
  /** Epoch ms. */
  exp: number
}

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000

function key(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "divina-web", "session-cookie-v1", 32))
}

export function newSession(token: string, admin: boolean, now = Date.now()): SessionData {
  return { token, admin, csrf: randomBytes(24).toString("base64url"), exp: now + SESSION_TTL_MS }
}

export function seal(data: SessionData, secret: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url")
}

/** Returns null for anything tampered with, signed with another secret, malformed or expired. */
export function open(value: string | undefined, secret: string, now = Date.now()): SessionData | null {
  if (!value) return null
  try {
    const raw = Buffer.from(value, "base64url")
    if (raw.length < 29) return null
    const decipher = createDecipheriv("aes-256-gcm", key(secret), raw.subarray(0, 12))
    decipher.setAuthTag(raw.subarray(12, 28))
    const json = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")
    const d = JSON.parse(json) as SessionData
    if (typeof d.token !== "string" || typeof d.csrf !== "string" || typeof d.exp !== "number" || d.exp <= now) return null
    return d
  } catch {
    return null
  }
}

export function csrfValid(session: Pick<SessionData, "csrf">, submitted: unknown): boolean {
  if (typeof submitted !== "string") return false
  const a = Buffer.from(session.csrf)
  const b = Buffer.from(submitted)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function cookieName(secure: boolean): string {
  return secure ? "__Host-divina_session" : "divina_session"
}

export function cookieOptions(secure: boolean) {
  return { httpOnly: true, secure, sameSite: "lax" as const, path: "/", maxAge: SESSION_TTL_MS / 1000 }
}
