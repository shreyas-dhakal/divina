export type SourceMode = "server" | "local"

export interface WebConfig {
  mode: SourceMode
  serverUrl: string
  org: string
  project: string
  sessionSecret: string
  cookieSecure: boolean
  /** True when a trusted reverse proxy sets X-Forwarded-For, so the sign-in limiter can key on the client. */
  trustProxy: boolean
}

export type ConfigResult = { ok: true; config: WebConfig } | { ok: false; problems: string[]; mode: SourceMode }

type Env = Record<string, string | undefined>

/**
 * Read configuration from env. `DIVINA_WEB_SOURCE` is `server` or `local`; when unset it is
 * `server` if `DIVINA_SERVER_URL` is set, else `local` (no server needed).
 */
export function readConfig(env: Env = process.env): ConfigResult {
  const url = env.DIVINA_SERVER_URL?.trim() ?? ""
  const requested = env.DIVINA_WEB_SOURCE?.trim()
  if (requested && requested !== "server" && requested !== "local") {
    return { ok: false, mode: "local", problems: [`DIVINA_WEB_SOURCE must be "server" or "local", got "${requested}"`] }
  }
  const mode: SourceMode = (requested as SourceMode | undefined) ?? (url ? "server" : "local")
  const trustProxy = env.DIVINA_TRUST_PROXY === "true"
  const secure = env.DIVINA_COOKIE_SECURE ? env.DIVINA_COOKIE_SECURE !== "false" : env.NODE_ENV === "production"
  if (mode === "local") {
    return { ok: true, config: { mode, serverUrl: "", org: "", project: "", sessionSecret: "", cookieSecure: secure, trustProxy } }
  }
  const problems: string[] = []
  const org = env.DIVINA_ORG?.trim() ?? ""
  const project = env.DIVINA_PROJECT?.trim() ?? ""
  const secret = env.DIVINA_SESSION_SECRET ?? ""
  if (!url) problems.push("DIVINA_SERVER_URL is not set")
  else if (!/^https?:\/\/[^/\s]+/.test(url)) problems.push("DIVINA_SERVER_URL must be an http(s) URL")
  if (!/^[a-z0-9][a-z0-9-]*$/.test(org)) problems.push("DIVINA_ORG must be the organisation slug")
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(project)) problems.push("DIVINA_PROJECT must be the project slug")
  if (secret.length < 32) problems.push("DIVINA_SESSION_SECRET must be at least 32 characters")
  if (problems.length) return { ok: false, mode, problems }
  return {
    ok: true,
    config: { mode, serverUrl: url.replace(/\/+$/, ""), org, project, sessionSecret: secret, cookieSecure: secure, trustProxy },
  }
}
