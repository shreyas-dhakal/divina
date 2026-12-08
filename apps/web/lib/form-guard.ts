import { redirect } from "next/navigation"

import { createClient, type DivinaClient } from "./api"
import type { WebConfig } from "./config"
import { csrfValid, type SessionData } from "./session"
import { config, getSession } from "./server-session"

/**
 * Gate for server actions that write: the app must be in server mode, the visitor signed in, and the
 * per-session CSRF token in the form must match. Returns a client bound to the session.
 */
export async function guardedClient(form: FormData): Promise<{ cfg: WebConfig; session: SessionData; client: DivinaClient }> {
  const cfg = config()
  if (!cfg.ok || cfg.config.mode !== "server") throw new Error("Not configured for a server")
  const session = await getSession(cfg.config)
  if (!session) redirect("/login?error=unauthorised")
  if (!csrfValid(session, form.get("csrf"))) throw new Error("Invalid form token. Reload the page and try again.")
  const c = cfg.config
  return { cfg: c, session, client: createClient({ baseUrl: c.serverUrl, org: c.org, project: c.project, token: session.bearer }) }
}
