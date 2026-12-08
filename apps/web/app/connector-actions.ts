"use server"

import { redirect } from "next/navigation"
import { revalidatePath } from "next/cache"

import { ApiError, createClient, type CheckResult, type ConnectorRun, type DivinaClient, type SyncResult } from "@/lib/api"
import { parseConfigJson, parseCredentials, parseName, secretsOf } from "@/lib/connector-form"
import { scrub } from "@/lib/redact"
import { csrfValid } from "@/lib/session"
import { config, getSession } from "@/lib/server-session"

/** What a failed action tells the page. Messages are scrubbed of any credential the person typed. */
export interface ActionProblem {
  message: string
  code?: string
  status?: number
}
export type Outcome<T = object> = ({ ok: true } & T) | { ok: false; problem: ActionProblem }
export interface FormState {
  done?: boolean
  problem?: ActionProblem
}

const PATH = "/settings/connectors"

async function client(csrf: unknown): Promise<DivinaClient> {
  const cfg = config()
  if (!cfg.ok || cfg.config.mode !== "server") throw new Error("Not configured for a server")
  const session = await getSession(cfg.config)
  if (!session) redirect("/login?error=unauthorised")
  if (!csrfValid(session, csrf)) throw new Error("Invalid form token. Reload the page and try again.")
  return createClient({ baseUrl: cfg.config.serverUrl, org: cfg.config.org, project: cfg.config.project, token: session.bearer })
}

function problem(e: unknown, secrets: readonly string[] = []): ActionProblem {
  if (e instanceof ApiError) {
    if (e.unauthorised) redirect("/login?error=unauthorised")
    return { message: scrub(e.detail, secrets), code: e.code, status: e.status || undefined }
  }
  return { message: scrub((e as Error).message, secrets) }
}

async function guarded<T extends object>(csrf: unknown, secrets: readonly string[], fn: (c: DivinaClient) => Promise<T>): Promise<Outcome<T>> {
  const c = await client(csrf)
  try {
    return { ok: true, ...(await fn(c)) }
  } catch (e) {
    return { ok: false, problem: problem(e, secrets) }
  }
}

export async function createConnectorAction(_prev: FormState, form: FormData): Promise<FormState> {
  const type = String(form.get("type") ?? "")
  const name = parseName(form.get("name"))
  const cfgJson = parseConfigJson(String(form.get("config") ?? ""))
  const creds = parseCredentials(form, type, true)
  const bad = [name, cfgJson, creds].find((r) => !r.ok)
  const c = await client(form.get("csrf"))
  if (bad && !bad.ok) return { problem: { message: bad.error } }
  if (!name.ok || !cfgJson.ok || !creds.ok || !creds.credentials) return { problem: { message: "Invalid form." } }
  const secrets = secretsOf(creds.credentials)
  const key = String(form.get("key") ?? "")
  try {
    await c.createConnector(
      { type, name: name.name, config: cfgJson.value, credentials: creds.credentials },
      /^[!-~]{1,128}$/.test(key) ? key : undefined,
    )
  } catch (e) {
    return { problem: problem(e, secrets) }
  }
  revalidatePath(PATH)
  return { done: true }
}

export async function updateConnectorAction(_prev: FormState, form: FormData): Promise<FormState> {
  const id = String(form.get("id") ?? "")
  const type = String(form.get("type") ?? "")
  const name = parseName(form.get("name"))
  const cfgJson = parseConfigJson(String(form.get("config") ?? ""))
  const replace = form.get("replaceCredentials") === "on"
  const creds = parseCredentials(form, type, replace)
  const bad = [name, cfgJson, creds].find((r) => !r.ok)
  const c = await client(form.get("csrf"))
  if (bad && !bad.ok) return { problem: { message: bad.error } }
  if (!name.ok || !cfgJson.ok || !creds.ok) return { problem: { message: "Invalid form." } }
  const secrets = secretsOf(creds.credentials)
  try {
    await c.updateConnector(id, {
      name: name.name,
      config: cfgJson.value,
      ...(creds.credentials ? { credentials: creds.credentials } : {}),
    })
  } catch (e) {
    return { problem: problem(e, secrets) }
  }
  revalidatePath(PATH)
  return { done: true }
}

export async function setEnabledAction(csrf: string, id: string, enabled: boolean): Promise<Outcome> {
  const r = await guarded(csrf, [], async (c) => {
    await c.updateConnector(id, { enabled })
    return {}
  })
  if (r.ok) revalidatePath(PATH)
  return r
}

export async function deleteConnectorAction(csrf: string, id: string): Promise<Outcome> {
  const r = await guarded(csrf, [], async (c) => {
    await c.deleteConnector(id)
    return {}
  })
  if (r.ok) revalidatePath(PATH)
  return r
}

export async function checkConnectorAction(csrf: string, id: string): Promise<Outcome<{ result: CheckResult }>> {
  return guarded(csrf, [], async (c) => ({ result: await c.checkConnector(id) }))
}

export async function syncConnectorAction(csrf: string, id: string): Promise<Outcome<{ sync: SyncResult }>> {
  const r = await guarded(csrf, [], async (c) => ({ sync: await c.syncConnector(id) }))
  if (r.ok) revalidatePath(PATH)
  return r
}

/** The newest run, for polling. */
export async function latestRunAction(csrf: string, id: string): Promise<Outcome<{ run: ConnectorRun | null }>> {
  return guarded(csrf, [], async (c) => ({ run: (await c.listConnectorRuns(id, { limit: 1 })).items[0] ?? null }))
}

export async function refreshConnectorsAction(): Promise<void> {
  revalidatePath(PATH)
}
