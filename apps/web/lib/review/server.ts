import { redirect } from "next/navigation"

import { ApiError } from "../api"
import { problemFrom, type Problem } from "../catalogue"
import type { WebConfig } from "../config"
import { config, getSession } from "../server-session"
import type { SessionData } from "../session"
import { createReviewClient, type ReviewClient } from "./api"

/**
 * Where the findings and approvals pages get their credentials: the signed-in human session (`dvs_…`)
 * is used for everything, including approval lists, decisions and the audit trail.
 */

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

/** The client for approvals, decisions and audit: the signed-in human session. */
export const humanClient = (cfg: WebConfig, session: SessionData): ReviewClient => make(cfg, session.bearer)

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
