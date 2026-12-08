import { beforeEach, expect, it, vi } from "vitest"

import { requestException } from "../app/approvals/actions"
import { humanClient, storeApproverSession } from "../lib/review/server"
import { APPROVAL_ID, FINDING_ID } from "./review-fixtures"

const state = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  session: { bearer: `dvs_00000000-0000-0000-0000-000000000000.${"S".repeat(43)}`, sid: "sid-1", csrf: "csrf-1", admin: true, issuedAt: Date.now(), exp: Date.now() + 60_000 },
  cfg: { org: "acme", project: "web", serverUrl: "http://s", cookieSecure: false, sessionSecret: "x".repeat(32), trustProxy: false, mode: "server" as const },
}))

vi.mock("next/navigation", () => ({
  redirect: (path: string) => { throw new Error(`NEXT_REDIRECT:${path}`) },
}))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => ({ value: state.cookie }),
    set: (_name: string, value: string) => { state.cookie = value },
  }),
}))
vi.mock("@/lib/server-session", () => ({
  config: () => ({ ok: true, config: state.cfg }),
  getSession: async () => state.session,
}))

beforeEach(() => {
  state.cookie = undefined
  vi.unstubAllGlobals()
})

function exceptionForm(csrf = state.session.csrf) {
  const form = new FormData()
  form.set("csrf", csrf)
  form.set("promiseId", "refund-window")
  form.set("summary", "Synthetic review")
  form.set("prUrl", "https://github.com/acme/web/pull/42")
  form.set("findingId", FINDING_ID)
  form.set("returnTo", `/findings/${FINDING_ID}`)
  form.set("key", "exception-key")
  return form
}

it("submits the configured project and redirects to the success message", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ id: APPROVAL_ID }))
  vi.stubGlobal("fetch", fetch)
  await expect(requestException(exceptionForm())).rejects.toThrow(`NEXT_REDIRECT:/findings/${FINDING_ID}?requested=${APPROVAL_ID}`)
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({ kind: "exception", project: "web", findingId: FINDING_ID })
  expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ "idempotency-key": "exception-key" })
})

it("refuses an invalid CSRF token before making an API request", async () => {
  const fetch = vi.fn()
  vi.stubGlobal("fetch", fetch)
  await expect(requestException(exceptionForm("stale"))).rejects.toThrow("Invalid form token")
  expect(fetch).not.toHaveBeenCalled()
})

it("uses the signed-in human session for approvals, with no pasted credential", async () => {
  expect(await humanClient(state.cfg, state.session)).not.toBeNull()
  const token = `dvs_00000000-0000-0000-0000-000000000000.${"A".repeat(43)}`
  await storeApproverSession(state.cfg, state.session, token)
  expect(await humanClient(state.cfg, { ...state.session, csrf: "new-sign-in" })).not.toBeNull()
})
