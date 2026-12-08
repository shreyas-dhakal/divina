import type { IssuedSession } from "./api"
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto"

/**
 * The web app's session cookie. The server owns the session (a row in `approval_sessions`,
 * created by token sign-in, rotated and revoked through `/v1/orgs/:org/auth/*`). This cookie only
 * carries the server's bearer for it, sealed with AES-256-GCM in an httpOnly cookie, so the browser
 * holds ciphertext and the bearer never reaches client JavaScript. It never holds an API token.
 */
export interface SessionData {
  /** The server-issued human session bearer (`dvs_…`). Server-side use only. */
  bearer: string
  /** The server's session id, for display and audit correlation. */
  sid: string
  /** Per-session CSRF secret, echoed back in a hidden field by every mutating form. */
  csrf: string
  /** Whether the session's membership role is admin (token settings need it). */
  admin: boolean
  /** Epoch ms the bearer was issued or last rotated. */
  issuedAt: number
  /** Epoch ms. Never later than the server's own expiry, which is the real limit. */
  exp: number
}

/** The longest the web app keeps a session cookie, even if the server would allow more. */
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000
/** A mutating action swaps the bearer for a fresh one when the current one is this old. */
export const ROTATE_AFTER_MS = 60 * 60 * 1000

function key(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "divina-web", "session-cookie-v2", 32))
}

export function newSession(issued: IssuedSession, now = Date.now()): SessionData {
  const serverExpiry = Date.parse(issued.expiresAt)
  return {
    bearer: issued.session,
    sid: issued.id,
    admin: issued.user.role === "admin",
    csrf: randomBytes(24).toString("base64url"),
    issuedAt: now,
    exp: Math.min(now + SESSION_TTL_MS, Number.isFinite(serverExpiry) ? serverExpiry : now),
  }
}

/** The same session after a rotation: new bearer, same CSRF secret, same expiry. */
export function rotated(session: SessionData, bearer: string, now = Date.now()): SessionData {
  return { ...session, bearer, issuedAt: now }
}

export function needsRotation(session: Pick<SessionData, "issuedAt">, now = Date.now()): boolean {
  return now - session.issuedAt >= ROTATE_AFTER_MS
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
    if (
      typeof d.bearer !== "string" || typeof d.sid !== "string" || typeof d.csrf !== "string" ||
      typeof d.issuedAt !== "number" || typeof d.exp !== "number" || d.exp <= now
    ) return null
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

/** httpOnly, Secure (production), SameSite=Lax so a link from elsewhere still lands signed in; mutations are POST + CSRF. */
export function cookieOptions(secure: boolean, session?: Pick<SessionData, "exp">, now = Date.now()) {
  const maxAge = session ? Math.max(1, Math.floor((session.exp - now) / 1000)) : SESSION_TTL_MS / 1000
  return { httpOnly: true, secure, sameSite: "lax" as const, path: "/", maxAge }
}
