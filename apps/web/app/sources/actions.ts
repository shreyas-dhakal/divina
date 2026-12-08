"use server"

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"

import { ApiError } from "@/lib/api"
import { guardedClient } from "@/lib/form-guard"
import { diffEdits, parseProposed, parseSourceForm, sourcesApi } from "@/lib/sources"

function message(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.unauthorised) redirect("/login?error=unauthorised")
    return `${e.detail}${e.code ? ` (${e.code})` : ""}`
  }
  return (e as Error).message
}

const back = (id: string, params: Record<string, string>) => `/sources/${encodeURIComponent(id)}?${new URLSearchParams(params)}`
const idOf = (form: FormData) => String(form.get("id") ?? "")
const key = (form: FormData) => String(form.get("key") ?? "")

export interface AddSourceState { error?: string }

export async function addSource(_prev: AddSourceState, form: FormData): Promise<AddSourceState> {
  const { client } = await guardedClient(form)
  const parsed = parseSourceForm(form)
  if (!parsed.ok) return { error: parsed.error }
  let id: string
  try {
    id = (await sourcesApi(client).createSource(parsed.input, key(form))).id
  } catch (e) {
    return { error: message(e) }
  }
  revalidatePath("/sources")
  redirect(back(id, { notice: "Source saved." }))
}

export async function runExtraction(form: FormData): Promise<void> {
  const { client } = await guardedClient(form)
  const id = idOf(form)
  let notice: string
  try {
    const r = await sourcesApi(client).extract(id, key(form))
    notice = r.reused ? "This text was already extracted. Showing the existing run." : "Extraction started."
  } catch (e) {
    redirect(back(id, { error: message(e) }))
  }
  revalidatePath(`/sources/${id}`)
  redirect(back(id, { notice }))
}

export async function saveCandidate(form: FormData): Promise<void> {
  const { client } = await guardedClient(form)
  const sourceId = String(form.get("sourceId") ?? "")
  const candidate = String(form.get("candidate") ?? "")
  const edits = diffEdits(parseProposed(form.get("proposed")), form)
  if (!Object.keys(edits).length) redirect(back(sourceId, { notice: "No changes to save." }))
  try {
    await sourcesApi(client).editCandidate(candidate, edits)
  } catch (e) {
    redirect(back(sourceId, { error: message(e) }))
  }
  revalidatePath(`/sources/${sourceId}`)
  redirect(back(sourceId, { notice: "Edits saved." }))
}

export async function acceptCandidate(form: FormData): Promise<void> {
  const { client } = await guardedClient(form)
  const sourceId = String(form.get("sourceId") ?? "")
  const candidate = String(form.get("candidate") ?? "")
  const edits = diffEdits(parseProposed(form.get("proposed")), form)
  let slug: string
  try {
    slug = (await sourcesApi(client).confirmCandidate(candidate, edits, key(form))).promise.id
  } catch (e) {
    redirect(back(sourceId, { error: message(e) }))
  }
  revalidatePath(`/sources/${sourceId}`)
  redirect(back(sourceId, { notice: `Promise "${slug}" created. It has no anchors yet, so no code is enforced by it.` }))
}

export async function rejectCandidate(form: FormData): Promise<void> {
  const { client } = await guardedClient(form)
  const sourceId = String(form.get("sourceId") ?? "")
  const reason = String(form.get("reason") ?? "").trim()
  if (!reason) redirect(back(sourceId, { error: "Say why the clause is rejected (1 to 500 characters)." }))
  try {
    await sourcesApi(client).rejectCandidate(String(form.get("candidate") ?? ""), reason, key(form))
  } catch (e) {
    redirect(back(sourceId, { error: message(e) }))
  }
  revalidatePath(`/sources/${sourceId}`)
  redirect(back(sourceId, { notice: "Clause rejected." }))
}
