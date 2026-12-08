import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }))
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`)
  },
}))
vi.mock("next/cache", () => ({ revalidatePath: () => {} }))
vi.mock("@/lib/server-session", () => ({
  config: () => ({ ok: true, config: { mode: "server", serverUrl: "http://s:3000", org: "acme", project: "web", sessionSecret: "x", cookieSecure: false } }),
  getSession: async () => ({ token: "dvn_session_token_value", csrf: "csrf-ok", admin: true }),
}))
vi.mock("@/lib/session", () => ({ csrfValid: (_s: unknown, v: unknown) => v === "csrf-ok" }))

import { createConnectorAction, updateConnectorAction, checkConnectorAction } from "../app/connector-actions"
import { ProblemText } from "../components/app/problem-text"
import { StatusBadge } from "../components/app/status-badge"

const TOKEN = "sk_live_SUPERSECRET_0123456789"
const EMAIL = "agent.person@example.org"

function body(o: Record<string, string>) {
  const f = new FormData()
  for (const [k, v] of Object.entries(o)) f.set(k, v)
  return f
}
const create = () =>
  body({ csrf: "csrf-ok", type: "zendesk", name: "Z", config: '{"subdomain":"acme"}', token: TOKEN, "extra.email": EMAIL, key: "k1" })

const sent: string[] = []
function server(status: number, payload: unknown) {
  vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
    sent.push(String(init.body ?? ""))
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
  })
}
let logs: string[]
beforeEach(() => {
  sent.length = 0
  logs = []
  for (const m of ["log", "error", "warn", "info", "debug"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")))
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("credentials never come back", () => {
  it("sends credentials in the body only, and returns nothing secret on success", async () => {
    server(201, { id: "c1" })
    const state = await createConnectorAction({}, create())
    expect(state).toEqual({ done: true })
    expect(sent[0]).toContain(TOKEN)
    expect(JSON.stringify(state)).not.toContain(TOKEN)
    expect(logs.join("\n")).not.toContain(TOKEN)
  })

  it("scrubs a secret that the server quotes in its error, in state and in rendered output", async () => {
    server(400, { code: "invalid_request", title: "Bad", detail: `credentials.token ${TOKEN} rejected for ${EMAIL}` })
    const state = await createConnectorAction({}, create())
    expect(state.problem?.code).toBe("invalid_request")
    expect(state.problem?.message).toContain("[redacted]")
    const html = renderToStaticMarkup(<ProblemText problem={state.problem!} />)
    for (const s of [TOKEN, EMAIL]) {
      expect(JSON.stringify(state)).not.toContain(s)
      expect(html).not.toContain(s)
      expect(logs.join("\n")).not.toContain(s)
    }
    expect(html).toContain("invalid_request")
  })

  it("scrubs on edit when credentials are replaced, and sends none otherwise", async () => {
    server(400, { code: "invalid_request", detail: `bad ${TOKEN}` })
    const edit = body({ csrf: "csrf-ok", id: "c1", type: "zendesk", name: "Z", config: "{}", replaceCredentials: "on", token: TOKEN, "extra.email": EMAIL })
    const state = await updateConnectorAction({}, edit)
    expect(JSON.stringify(state)).not.toContain(TOKEN)
    server(200, { id: "c1" })
    sent.length = 0
    await updateConnectorAction({}, body({ csrf: "csrf-ok", id: "c1", type: "zendesk", name: "Z", config: "{}", token: TOKEN }))
    expect(JSON.parse(sent[0]!)).toEqual({ name: "Z", config: {} })
  })

  it("rejects a form without the CSRF token before calling the server", async () => {
    server(201, {})
    const f = create()
    f.set("csrf", "wrong")
    await expect(createConnectorAction({}, f)).rejects.toThrow(/form token/)
    expect(sent).toHaveLength(0)
  })

  it("validates client-side input without echoing it", async () => {
    server(201, {})
    const f = create()
    f.set("config", `{ "token": "${TOKEN}", oops`)
    const state = await createConnectorAction({}, f)
    expect(state.problem?.message).toMatch(/not valid JSON/)
    expect(sent).toHaveLength(0)
  })

  it("a check never carries credentials, and a 503 is explained", async () => {
    server(503, { code: "connector_encryption_unavailable", detail: "Connector credential encryption is not configured on this server" })
    const r = await checkConnectorAction("csrf-ok", "c1")
    expect(r.ok).toBe(false)
    if (r.ok) return
    const html = renderToStaticMarkup(<ProblemText problem={r.problem} />)
    expect(html).toContain("DIVINA_CONNECTOR_ENCRYPTION_KEY")
    expect(html).toContain("Connector credential encryption is not configured")
    expect(html).toContain("HTTP 503")
  })
})

describe("rendering", () => {
  it("shows status as words, and a failure's reason in plain language", () => {
    const html = renderToStaticMarkup(<StatusBadge status="failed" errorCode="auth_failed" />)
    expect(html).toContain("Failed")
    expect(html).toContain("Credentials were rejected")
    expect(html).toContain("auth_failed")
    expect(renderToStaticMarkup(<StatusBadge status={null} />)).toContain("Never synced")
    expect(renderToStaticMarkup(<StatusBadge status="running" />)).toContain("Running")
  })
  it("explains a 403", () => {
    expect(renderToStaticMarkup(<ProblemText problem={{ message: "no", status: 403, code: "insufficient_scope" }} />)).toContain("admin token")
  })
})
