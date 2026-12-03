import type { CreateTokenInput } from "./api"

export const SCOPE_CHOICES = [
  "promises:read", "promises:write", "admin", "findings:write", "findings:read",
  "impact:read", "approvals:request", "sync:write",
] as const
export const KIND_CHOICES = ["agent", "ci", "service"] as const

type Form = { get(name: string): unknown; getAll(name: string): unknown[] }

/** Validate the create-token form before it goes to the server (which validates again). */
export function parseCreateForm(f: Form): { ok: true; input: CreateTokenInput } | { ok: false; error: string } {
  const name = String(f.get("name") ?? "").trim()
  if (!name || name.length > 80) return { ok: false, error: "Give the token a name of 1 to 80 characters." }
  const kind = String(f.get("kind") ?? "")
  if (!(KIND_CHOICES as readonly string[]).includes(kind)) return { ok: false, error: "Choose a token kind." }
  const scopes = f.getAll("scopes").map(String)
  if (!scopes.length || scopes.some((s) => !(SCOPE_CHOICES as readonly string[]).includes(s))) {
    return { ok: false, error: "Choose at least one scope." }
  }
  const days = Number(f.get("days"))
  if (!Number.isInteger(days) || days < 1 || days > 365) return { ok: false, error: "Expiry must be 1 to 365 days." }
  const project = String(f.get("project") ?? "")
  return {
    ok: true,
    input: {
      name,
      kind: kind as CreateTokenInput["kind"],
      scopes: [...new Set(scopes)],
      project: project || null,
      expiresInDays: days,
    },
  }
}

/** "3 days", "in 2 h", "5 min ago": a short relative time, or "never" for null. */
export function relativeTime(iso: string | null, now = Date.now()): string {
  if (!iso) return "never"
  const ms = Date.parse(iso) - now
  const abs = Math.abs(ms)
  const unit = abs >= 86_400_000 ? [86_400_000, "d"] : abs >= 3_600_000 ? [3_600_000, "h"] : [60_000, "min"]
  const n = Math.max(1, Math.round(abs / (unit[0] as number)))
  return ms >= 0 ? `in ${n} ${unit[1]}` : `${n} ${unit[1]} ago`
}
