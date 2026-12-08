"use server"

import { cookies, headers } from "next/headers"
import { redirect } from "next/navigation"
import { revalidatePath } from "next/cache"

import { ApiError, createClient, type TokenItem } from "@/lib/api"
import { loginFormTokenValid, loginNonceCookie, loginNonceOptions } from "@/lib/login-csrf"
import { clientKey, SignInLimiter } from "@/lib/rate-limit"
import { cookieName, cookieOptions, csrfValid, needsRotation, newSession, rotated, seal } from "@/lib/session"
import { config, getSession } from "@/lib/server-session"
import { parseCreateForm } from "@/lib/token-form"

export interface LoginState { error?: string }
export interface CreateState { error?: string; secret?: string; item?: TokenItem }

const TOKEN_SHAPE = /^dvn_[0-9a-f-]{36}\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/

// One limiter per process, kept on globalThis so every bundle that imports this module shares it.
const limiterKey = Symbol.for("divina.web.signInLimiter")
function signInLimiter(): SignInLimiter {
  const g = globalThis as { [limiterKey]?: SignInLimiter }
  return (g[limiterKey] ??= new SignInLimiter())
}

/**
 * Interim sign-in. The pasted API token is sent to the server once, over the server-to-server
 * connection, in exchange for a human session; the token is not stored anywhere. Order matters:
 * the form's CSRF token is checked first, then the rate limit, and only then is the token used.
 */
export async function login(_prev: LoginState, form: FormData): Promise<LoginState> {
  const cfg = config()
  if (!cfg.ok || cfg.config.mode !== "server") return { error: "The app is not configured for a server." }
  const c = cfg.config
  const jar = await cookies()
  const nonce = jar.get(loginNonceCookie(c.cookieSecure))?.value
  if (!loginFormTokenValid(nonce, form.get("loginToken"), c.sessionSecret)) {
    return { error: "The sign-in form expired or did not come from this site. Reload the page and try again." }
  }
  const h = await headers()
  const key = clientKey(h, c.trustProxy)
  const attempt = signInLimiter().attempt(key)
  if (!attempt.ok) {
    const minutes = Math.max(1, Math.ceil(attempt.retryAfterSeconds / 60))
    return { error: `Too many sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` }
  }
  const token = String(form.get("token") ?? "").trim()
  if (!TOKEN_SHAPE.test(token)) return { error: "That does not look like a Divina API token (dvn_…)." }
  const client = createClient({ baseUrl: c.serverUrl, org: c.org, project: c.project, token })
  let session
  try {
    session = newSession(await client.tokenSignIn(c.trustProxy && key !== "shared" ? key : undefined))
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.status === 429) return { error: "The server is limiting sign-in attempts. Wait a few minutes and try again." }
      return { error: `The server did not accept this token: ${e.detail}${e.code ? ` (${e.code})` : ""}` }
    }
    return { error: (e as Error).message }
  }
  jar.set(cookieName(c.cookieSecure), seal(session, c.sessionSecret), cookieOptions(c.cookieSecure, session))
  jar.set(loginNonceCookie(c.cookieSecure), "", { ...loginNonceOptions(c.cookieSecure), maxAge: 0 })
  redirect("/promises")
}

async function checked(form: FormData, rotate = true) {
  const cfg = config()
  if (!cfg.ok || cfg.config.mode !== "server") throw new Error("Not configured for a server")
  let session = await getSession(cfg.config)
  if (!session) redirect("/login?error=unauthorised")
  if (!csrfValid(session, form.get("csrf"))) throw new Error("Invalid form token. Reload the page and try again.")
  if (rotate && needsRotation(session)) {
    // Rotation: the server swaps the secret, so an older copy of the cookie stops working.
    try {
      const client = createClient({ baseUrl: cfg.config.serverUrl, org: cfg.config.org, project: cfg.config.project, token: session.bearer })
      session = rotated(session, (await client.rotateSession()).session)
      ;(await cookies()).set(cookieName(cfg.config.cookieSecure), seal(session, cfg.config.sessionSecret), cookieOptions(cfg.config.cookieSecure, session))
    } catch (e) {
      if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
      throw e
    }
  }
  return { cfg: cfg.config, session }
}

/** Ends the session on the server (revoking it) and then drops the cookie. */
export async function logout(form: FormData): Promise<void> {
  const { cfg, session } = await checked(form, false)
  try {
    await createClient({ baseUrl: cfg.serverUrl, org: cfg.org, project: cfg.project, token: session.bearer }).logout()
  } catch {
    // Already expired or revoked, or the server is unreachable: the cookie goes either way.
  }
  ;(await cookies()).set(cookieName(cfg.cookieSecure), "", { ...cookieOptions(cfg.cookieSecure), maxAge: 0 })
  redirect("/login")
}

export async function createToken(_prev: CreateState, form: FormData): Promise<CreateState> {
  const { cfg, session } = await checked(form)
  const parsed = parseCreateForm(form)
  if (!parsed.ok) return { error: parsed.error }
  const key = String(form.get("key") ?? "")
  try {
    const client = createClient({ baseUrl: cfg.serverUrl, org: cfg.org, project: cfg.project, token: session.bearer })
    const { token, item } = await client.createToken(parsed.input, /^[!-~]{1,128}$/.test(key) ? key : undefined)
    revalidatePath("/settings/tokens")
    return { secret: token, item }
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.unauthorised) redirect("/login?error=unauthorised")
      return { error: `${e.detail}${e.code ? ` (${e.code})` : ""}` }
    }
    return { error: (e as Error).message }
  }
}

export async function revokeToken(form: FormData): Promise<void> {
  const { cfg, session } = await checked(form)
  const id = String(form.get("id") ?? "")
  const client = createClient({ baseUrl: cfg.serverUrl, org: cfg.org, project: cfg.project, token: session.bearer })
  try {
    await client.revokeToken(id)
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    const msg = e instanceof ApiError ? `${e.detail}${e.code ? ` (${e.code})` : ""}` : (e as Error).message
    redirect(`/settings/tokens?error=${encodeURIComponent(msg)}`)
  }
  revalidatePath("/settings/tokens")
  redirect("/settings/tokens?revoked=1")
}
