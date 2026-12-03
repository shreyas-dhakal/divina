"use server"

import { cookies } from "next/headers"
import { redirect } from "next/navigation"
import { revalidatePath } from "next/cache"

import { ApiError, createClient, type TokenItem } from "@/lib/api"
import { cookieName, cookieOptions, csrfValid, newSession, seal } from "@/lib/session"
import { config, getSession } from "@/lib/server-session"
import { parseCreateForm } from "@/lib/token-form"

export interface LoginState { error?: string }
export interface CreateState { error?: string; secret?: string; item?: TokenItem }

const TOKEN_SHAPE = /^dvn_[0-9a-f-]{36}\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/

export async function login(_prev: LoginState, form: FormData): Promise<LoginState> {
  const cfg = config()
  if (!cfg.ok || cfg.config.mode !== "server") return { error: "The app is not configured for a server." }
  const c = cfg.config
  const token = String(form.get("token") ?? "").trim()
  if (!TOKEN_SHAPE.test(token)) return { error: "That does not look like a Divina API token (dvn_…)." }
  const client = createClient({ baseUrl: c.serverUrl, org: c.org, project: c.project, token })
  let admin = false
  try {
    await client.listPromises() // proves the token is valid, in this org and project, and can read
    admin = await client.listTokens().then(() => true, (e) => {
      if (e instanceof ApiError && e.status === 403) return false
      throw e
    })
  } catch (e) {
    if (e instanceof ApiError) return { error: `The server rejected this token: ${e.detail}${e.code ? ` (${e.code})` : ""}` }
    return { error: (e as Error).message }
  }
  ;(await cookies()).set(cookieName(c.cookieSecure), seal(newSession(token, admin), c.sessionSecret), cookieOptions(c.cookieSecure))
  redirect("/promises")
}

async function checked(form: FormData) {
  const cfg = config()
  if (!cfg.ok || cfg.config.mode !== "server") throw new Error("Not configured for a server")
  const session = await getSession(cfg.config)
  if (!session) redirect("/login?error=unauthorised")
  if (!csrfValid(session, form.get("csrf"))) throw new Error("Invalid form token. Reload the page and try again.")
  return { cfg: cfg.config, session }
}

export async function logout(form: FormData): Promise<void> {
  const { cfg } = await checked(form)
  ;(await cookies()).delete(cookieName(cfg.cookieSecure))
  redirect("/login")
}

export async function createToken(_prev: CreateState, form: FormData): Promise<CreateState> {
  const { cfg, session } = await checked(form)
  const parsed = parseCreateForm(form)
  if (!parsed.ok) return { error: parsed.error }
  const key = String(form.get("key") ?? "")
  try {
    const client = createClient({ baseUrl: cfg.serverUrl, org: cfg.org, project: cfg.project, token: session.token })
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
  const client = createClient({ baseUrl: cfg.serverUrl, org: cfg.org, project: cfg.project, token: session.token })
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
