import { cookies } from "next/headers"
import { redirect } from "next/navigation"

import { ApiError } from "../api"
import { problemFrom, type Problem } from "../catalogue"
import type { WebConfig } from "../config"
import { config, getSession } from "../server-session"
import { csrfValid, open, seal, type SessionData } from "../session"
import { createReviewClient, type ReviewClient } from "./api"
import { HUMAN_SESSION } from "./view"

/**
 * Where the findings and approvals pages get their credentials.
 *
 * Findings and approval *requests* use the signed-in API token (via the existing session helper).
 * Approval lists, decisions and the audit trail need a *human session* (`dvs_…`) on the server, which the
 * interim API-token sign-in cannot provide. Until the session work lands, a human session is pasted
 * on /approvals and kept in its own sealed, httpOnly cookie. If the signed-in token already is a
 * human session, that is used instead.
 */
const APPROVER_COOKIE = "divina_approver"
const approverSecret = (cfg: WebConfig) => `divina-approver:${cfg.sessionSecret}`

export type Ctx =
  | { state: "ready"; cfg: WebConfig; session: SessionData }
  | { state: "problem"; problem: Problem }

export async function context(): Promise<Ctx> {
  const cfg = config()
  if (!cfg.ok) return { state: "problem", problem: { title: "Configuration problem", detail: cfg.problems.join("; ") } }
  if (cfg.config.mode !== "server") {
    return {
      state: "problem",
      problem: { title: "Needs a server", detail: "Findings and approvals live on the Divina server. Local preview reads only PROMISES.md." },
    }
  }
  const session = await getSession(cfg.config)
  if (!session) redirect("/login")
  return { state: "ready", cfg: cfg.config, session }
}

const make = (cfg: WebConfig, token: string): ReviewClient =>
  createReviewClient({ baseUrl: cfg.serverUrl, org: cfg.org, project: cfg.project, token })

export const apiClient = (cfg: WebConfig, session: SessionData) => make(cfg, session.bearer)

function approverCookieName(cfg: WebConfig) {
  return cfg.cookieSecure ? "__Host-" + APPROVER_COOKIE : APPROVER_COOKIE
}

/** The human-session bearer for decisions, approval lists and audit, or null when there is none. */
export async function humanClient(cfg: WebConfig, session: SessionData): Promise<ReviewClient | null> {
  if (HUMAN_SESSION.test(session.bearer)) return make(cfg, session.bearer)
  const jar = await cookies()
  const held = open(jar.get(approverCookieName(cfg))?.value, approverSecret(cfg))
  return held && csrfValid(session, held.csrf) && HUMAN_SESSION.test(held.bearer) ? make(cfg, held.bearer) : null
}

export async function storeApproverSession(cfg: WebConfig, session: SessionData, token: string) {
  const data: SessionData = { bearer: token, sid: session.sid, csrf: session.csrf, admin: false, issuedAt: Date.now(), exp: session.exp }
  ;(await cookies()).set(approverCookieName(cfg), seal(data, approverSecret(cfg)), {
    httpOnly: true, secure: cfg.cookieSecure, sameSite: "lax", path: "/", maxAge: Math.max(0, Math.floor((session.exp - Date.now()) / 1000)),
  })
}

export async function clearApproverSession(cfg: WebConfig) {
  ;(await cookies()).delete(approverCookieName(cfg))
}

export type Loaded<T> = { state: "ok"; data: T } | { state: "problem"; problem: Problem } | { state: "not-found" }

/** Run a read; 401 on an API token sends the user to sign in, 404 becomes not-found, anything else a problem card. */
export async function load<T>(title: string, fn: () => Promise<T>, { human = false } = {}): Promise<Loaded<T>> {
  try {
    return { state: "ok", data: await fn() }
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.status === 404) return { state: "not-found" }
      if (e.unauthorised && !human) redirect("/login?error=unauthorised")
    }
    return { state: "problem", problem: problemFrom(e, title) }
  }
}
