import type { DivinaClient } from "./api"

export const SOURCE_KINDS = ["terms", "contract", "compliance", "policy", "support", "call", "other"] as const
export const SENSITIVITIES = ["public", "internal", "restricted"] as const
export type SourceKind = (typeof SOURCE_KINDS)[number]
export type Sensitivity = (typeof SENSITIVITIES)[number]
export type ImportStatus = "queued" | "running" | "ready" | "failed"

export interface SourceItem {
  id: string
  title: string
  kind: SourceKind
  sensitivity: Sensitivity
  url: string | null
  sha256: string
  version: number
  bytes: number
  createdAt: string
  updatedAt: string
  change?: "created" | "updated" | "unchanged"
  latestImport?: { id: string; status: ImportStatus } | null
}

export interface ImportItem {
  id: string
  sourceId: string
  status: ImportStatus
  extractor: string
  stats: Record<string, unknown>
  errorCode: string | null
  startedAt: string
  finishedAt: string | null
  /** True when the source text changed after this extraction ran. */
  sourceChangedSince?: boolean
}

export type CandidateState = "proposed" | "confirmed" | "rejected" | "superseded"
export const CANDIDATE_FILTERS = ["proposed", "confirmed", "rejected", "all"] as const
export type CandidateFilter = (typeof CANDIDATE_FILTERS)[number]

export interface Proposed {
  id?: string
  promise?: string
  severity?: string
  owner?: string
  value?: Record<string, string | number | boolean>
  scope?: Record<string, string>
  source?: string
}

export interface Candidate {
  id: string
  importId: string
  sourceId: string
  state: CandidateState
  proposed: Proposed
  quote: string
  quoteLocation: { start: number; end: number; locator?: string }
  confidence: number
  rationale: string
  adjustments: string[]
  edited: boolean
  editedBy: string | null
  resolvedBy: string | null
  resolvedAt: string | null
  rejectReason: string | null
  /** Slug of the promise a confirmed candidate became. */
  promiseId: string | null
}

export interface Unconverted {
  quote: string
  reason: string
  quoteLocation: { start: number; end: number; locator?: string }
}

export interface CreateSourceInput {
  title: string
  kind: SourceKind
  sensitivity: Sensitivity
  text?: string
  url?: string
}

const base = (c: DivinaClient) => c.paths.project
const key = (k?: string): Record<string, string> => (k &&/^[!-~]{1,128}$/.test(k) ? { "idempotency-key": k } : {})
const json = { "content-type": "application/json" }

/** Typed calls for the source-import endpoints, over the shared client. */
export function sourcesApi(client: DivinaClient) {
  const b = base(client)
  const enc = encodeURIComponent
  return {
    async listSources(): Promise<SourceItem[]> {
      return (await client.request<{ items: SourceItem[] }>(`${b}/sources`)).items
    },
    getSource: (id: string) => client.request<SourceItem>(`${b}/sources/${enc(id)}`),
    createSource: (input: CreateSourceInput, idempotencyKey?: string) =>
      client.request<SourceItem>(`${b}/sources`, {
        method: "POST",
        body: JSON.stringify(input),
        headers: { ...json, ...key(idempotencyKey) },
      }),
    extract: (id: string, idempotencyKey?: string) =>
      client.request<{ import: ImportItem; reused: boolean }>(`${b}/sources/${enc(id)}/extract`, {
        method: "POST",
        body: "{}",
        headers: { ...json, ...key(idempotencyKey) },
      }),
    getImport: (id: string) => client.request<ImportItem>(`${b}/imports/${enc(id)}`),
    listCandidates: (sourceId: string, state: CandidateFilter) =>
      client.request<{ items: Candidate[]; unconverted: Unconverted[] }>(
        `${b}/sources/${enc(sourceId)}/candidates?state=${state}&limit=200`,
      ),
    editCandidate: (id: string, edits: CandidateEdits) =>
      client.request<Candidate>(`${b}/candidates/${enc(id)}`, { method: "PATCH", body: JSON.stringify(edits), headers: json }),
    confirmCandidate: (id: string, edits: CandidateEdits, idempotencyKey?: string) =>
      client.request<{ candidate: Candidate; promise: { id: string }; replay: boolean }>(`${b}/candidates/${enc(id)}/confirm`, {
        method: "POST",
        body: JSON.stringify(edits),
        headers: { ...json, ...key(idempotencyKey) },
      }),
    rejectCandidate: (id: string, reason: string, idempotencyKey?: string) =>
      client.request<{ candidate: Candidate; replay: boolean }>(`${b}/candidates/${enc(id)}/reject`, {
        method: "POST",
        body: JSON.stringify({ reason }),
        headers: { ...json, ...key(idempotencyKey) },
      }),
  }
}

// ---------------------------------------------------------------- pure helpers

export type SyncState = "never" | "queued" | "running" | "ready" | "failed" | "stale"
export interface SyncView {
  state: SyncState
  label: string
  detail?: string
}

/** What to show for a source's extraction status. `imp` is the full import when it was fetched. */
export function syncView(latest: { status: ImportStatus } | null | undefined, imp?: ImportItem | null): SyncView {
  if (!latest) return { state: "never", label: "Not extracted" }
  if (latest.status === "failed") {
    return { state: "failed", label: "Extraction failed", detail: imp?.errorCode ?? undefined }
  }
  if (latest.status === "ready" && imp?.sourceChangedSince) {
    return { state: "stale", label: "Text changed since extraction", detail: "Run extraction again to refresh candidates." }
  }
  const labels = { queued: "Queued", running: "Running", ready: "Extracted" } as const
  return { state: latest.status, label: labels[latest.status] }
}

export const isActive = (s: { status: ImportStatus } | null | undefined) => s?.status === "queued" || s?.status === "running"

/** Counts the importer records in `stats` as numbers, ignoring anything else. */
export function numericStats(stats: Record<string, unknown>): [string, number][] {
  return Object.entries(stats).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]))
}

export function parseCandidateFilter(v: string | undefined): CandidateFilter {
  return (CANDIDATE_FILTERS as readonly string[]).includes(v ?? "") ? (v as CandidateFilter) : "proposed"
}

export function confidenceLabel(c: number): string {
  const pct = Math.round(Math.min(1, Math.max(0, c)) * 100)
  return `${pct}% ${c >= 0.8 ? "high" : c >= 0.5 ? "medium" : "low"}`
}

/** The proposal the form was rendered from, carried in a hidden field. Anything unreadable becomes empty. */
export function parseProposed(raw: unknown): Proposed {
  try {
    const v = JSON.parse(String(raw ?? "{}")) as unknown
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Proposed) : {}
  } catch {
    return {}
  }
}

const EDIT_FIELDS = ["id", "promise", "severity", "owner"] as const
type CandidateEdits = Partial<Record<(typeof EDIT_FIELDS)[number], string | null>>
type Form = { get(name: string): unknown }

/** Only the fields the reviewer actually changed, so an untouched confirm sends `{}`. */
export function diffEdits(proposed: Proposed, form: Form): CandidateEdits {
  const edits: CandidateEdits = {}
  for (const f of EDIT_FIELDS) {
    const raw = form.get(f)
    if (raw === null || raw === undefined) continue
    const v = String(raw).trim()
    if (v !== (proposed[f] ?? "")) edits[f] = f === "owner" && v === "" ? null : v
  }
  return edits
}

/** Validate the add-source form. The server validates again. */
export function parseSourceForm(f: Form): { ok: true; input: CreateSourceInput } | { ok: false; error: string } {
  const title = String(f.get("title") ?? "").trim()
  if (!title || title.length > 200) return { ok: false, error: "Give the source a title of 1 to 200 characters." }
  const kind = String(f.get("kind") ?? "")
  if (!(SOURCE_KINDS as readonly string[]).includes(kind)) return { ok: false, error: "Choose a source kind." }
  const sensitivity = String(f.get("sensitivity") ?? "internal")
  if (!(SENSITIVITIES as readonly string[]).includes(sensitivity)) return { ok: false, error: "Choose a sensitivity." }
  const text = String(f.get("text") ?? "")
  const url = String(f.get("url") ?? "").trim()
  if (text.trim() && url) return { ok: false, error: "Provide the document text or a URL, not both." }
  if (!text.trim() && !url) return { ok: false, error: "Provide the document text or a public URL." }
  if (url) {
    if (sensitivity !== "public") return { ok: false, error: "Only public sources can be fetched by URL. Paste internal or restricted text instead." }
    if (!/^https:\/\/[^/\s]+/i.test(url)) return { ok: false, error: "The URL must start with https://." }
    return { ok: true, input: { title, kind: kind as SourceKind, sensitivity: sensitivity as Sensitivity, url } }
  }
  return { ok: true, input: { title, kind: kind as SourceKind, sensitivity: sensitivity as Sensitivity, text } }
}
