import { cookies } from "next/headers"
import { redirect } from "next/navigation"

import { createClient, type DivinaClient } from "./api"
import { readConfig, type WebConfig } from "./config"
import { cookieName, open, type SessionData } from "./session"

/** The config, or the problems with it. Pages render the problems instead of crashing. */
export function config() {
  return readConfig()
}

export async function getSession(cfg: WebConfig): Promise<SessionData | null> {
  if (cfg.mode !== "server") return null
  const jar = await cookies()
  return open(jar.get(cookieName(cfg.cookieSecure))?.value, cfg.sessionSecret)
}

/** The signed-in session and an API client bound to it, or a redirect to /login. */
export async function requireClient(cfg: WebConfig): Promise<{ session: SessionData; client: DivinaClient }> {
  const session = await getSession(cfg)
  if (!session) redirect("/login")
  return {
    session,
    client: createClient({ baseUrl: cfg.serverUrl, org: cfg.org, project: cfg.project, token: session.bearer }),
  }
}
