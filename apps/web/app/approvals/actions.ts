"use server"

import { redirect } from "next/navigation"
import { revalidatePath } from "next/cache"

import { ApiError } from "@/lib/api"
import { createReviewClient } from "@/lib/review/api"
import { apiClient, humanClient } from "@/lib/review/server"
import { HUMAN_SESSION, parseDecisionForm, parseExceptionForm } from "@/lib/review/view"
import { config, getSession } from "@/lib/server-session"
import { csrfValid } from "@/lib/session"

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

async function checked(form: FormData) {
  const cfg = config()
  if (!cfg.ok || cfg.config.mode !== "server") throw new Error("Not configured for a server")
  const session = await getSession(cfg.config)
  if (!session) redirect("/login?error=unauthorised")
  if (!csrfValid(session, form.get("csrf"))) throw new Error("Invalid form token. Reload the page and try again.")
  return { cfg: cfg.config, session }
}

const message = (e: unknown) => (e instanceof ApiError ? `${e.detail}${e.code ? ` (${e.code})` : ""}` : (e as Error).message)
const back = (path: string, key: string, value: string): never => redirect(`${path}${path.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}`)

/** Only same-app finding and approval pages are valid return targets. */
function returnTo(form: FormData, fallback: string): string {
  const v = String(form.get("returnTo") ?? "")
  return /^\/(?:findings|approvals)(?:\/[0-9a-f-]{36})?$/i.test(v) ? v : fallback
}

export async function decide(form: FormData): Promise<void> {
  const { cfg, session } = await checked(form)
  const id = String(form.get("id") ?? "")
  if (!UUID.test(id)) throw new Error("Invalid approval id")
  const path = `/approvals/${id}`
  const kind = String(form.get("kind") ?? "")
  if (kind !== "promise_change" && kind !== "exception" && kind !== "repo_edit") throw new Error("Invalid approval kind")
  const parsed = parseDecisionForm(form, kind)
  if (!parsed.ok) return back(path, "error", parsed.error)
  const client = humanClient(cfg, session)
  try {
    await client.decide(id, parsed.input, String(form.get("key") ?? ""))
  } catch (e) {
    return back(path, "error", message(e))
  }
  revalidatePath("/approvals")
  revalidatePath(path)
  redirect(`${path}?decided=1`)
}

export async function requestException(form: FormData): Promise<void> {
  const { cfg, session } = await checked(form)
  const target = returnTo(form, "/findings")
  const parsed = parseExceptionForm(form)
  if (!parsed.ok) return back(target, "error", parsed.error)
  let id: string
  try {
    const r = await apiClient(cfg, session).requestException({ ...parsed.input, project: cfg.project }, String(form.get("key") ?? ""))
    id = r.id
  } catch (e) {
    if (e instanceof ApiError && e.unauthorised) redirect("/login?error=unauthorised")
    return back(target, "error", message(e))
  }
  revalidatePath("/approvals")
  return back(target, "requested", id)
}
