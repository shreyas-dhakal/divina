import type { DivinaClient, HostedPromise } from "./api"
import { codeStatus } from "./anchors"

export interface FindingMatch {
  promiseId: string
  promiseRev: number
  reasons: { kind: string; path: string; anchor: string }[]
}
export interface FindingItem {
  id: string
  repo: string | null
  prRef: string | null
  ref: string | null
  headSha: string | null
  reportedBy: string
  via: string
  severity: string
  verdict: string | null
  createdAt: string
  matches: FindingMatch[]
  approvalState: { id: string; status: string }[]
}
export interface ExceptionItem {
  promiseId: string
  active: boolean
  approvalId?: string
  expiresAt?: string
  deciderRole?: string
}
export interface ExceptionRow extends ExceptionItem {
  prRef: string
}

export function reportsApi(client: DivinaClient) {
  const b = client.paths.project
  return {
    async listFindings(limit = 500): Promise<{ items: FindingItem[]; truncated: boolean }> {
      const r = await client.request<{ items: FindingItem[]; nextCursor: string | null }>(`${b}/findings?limit=${limit}`)
      return { items: r.items, truncated: r.nextCursor !== null }
    },
    async exceptionsFor(prRef: string, promiseIds: string[]): Promise<ExceptionItem[]> {
      const qs = `prRef=${encodeURIComponent(prRef)}&promises=${encodeURIComponent(promiseIds.join(","))}`
      return (await client.request<{ items: ExceptionItem[] }>(`${b}/exceptions?${qs}`)).items
    },
  }
}

// ---------------------------------------------------------------- aggregation

export interface Coverage {
  total: number
  /** Anchors exist and a person confirmed them. */
  confirmed: number
  /** Anchors exist but are not confirmed yet. */
  unconfirmed: number
  /** No anchors: the detector cannot see this promise. */
  none: number
  enforced: number
  bySeverity: Record<string, number>
  /** Percentage (0 to 100, one decimal) of promises with confirmed anchors. */
  confirmedPct: number
}

export function pct(part: number, whole: number): number {
  return whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10
}

export function coverage(promises: HostedPromise[]): Coverage {
  const c: Coverage = { total: promises.length, confirmed: 0, unconfirmed: 0, none: 0, enforced: 0, bySeverity: {}, confirmedPct: 0 }
  for (const p of promises) {
    c[codeStatus(p)]++
    if (p.enforce) c.enforced++
    c.bySeverity[p.severity] = (c.bySeverity[p.severity] ?? 0) + 1
  }
  c.confirmedPct = pct(c.confirmed, c.total)
  return c
}

/** A finding is open when it matched promises and no approval on it has been approved. */
export function isOpenFinding(f: FindingItem): boolean {
  return f.matches.length > 0 && !f.approvalState.some((a) => a.status === "approved")
}

export interface FindingsSummary {
  total: number
  open: number
  bySeverity: Record<string, number>
  approvals: Record<string, number>
}

export function summariseFindings(findings: FindingItem[]): FindingsSummary {
  const s: FindingsSummary = { total: findings.length, open: 0, bySeverity: {}, approvals: {} }
  for (const f of findings) {
    if (isOpenFinding(f)) {
      s.open++
      s.bySeverity[f.severity] = (s.bySeverity[f.severity] ?? 0) + 1
    }
    for (const a of f.approvalState) s.approvals[a.status] = (s.approvals[a.status] ?? 0) + 1
  }
  return s
}

/** Check the newest PRs and combine their matched promises across the available findings. */
export function exceptionTargets(findings: FindingItem[], cap = 20): { prRef: string; promiseIds: string[] }[] {
  const targets = new Map<string, Set<string>>()
  for (const f of [...findings].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    if (!f.prRef || f.matches.length === 0) continue
    let ids = targets.get(f.prRef)
    if (!ids) {
      if (targets.size >= cap) continue
      targets.set(f.prRef, ids = new Set())
    }
    for (const match of f.matches) {
      if (ids.size >= 100) break
      ids.add(match.promiseId)
    }
  }
  return Array.from(targets, ([prRef, ids]) => ({ prRef, promiseIds: [...ids] }))
}

export interface ReportData {
  generatedAt: string
  label: string
  mode: "server" | "local"
  promises: HostedPromise[]
  coverage: Coverage
  /** null when findings could not be read, with the reason in `notes`. */
  findings: FindingItem[] | null
  findingsTruncated: boolean
  findingsSummary: FindingsSummary | null
  exceptions: ExceptionRow[] | null
  exceptionsChecked: number
  notes: string[]
}

// ---------------------------------------------------------------- export

/** Neutralise spreadsheet formula injection, then quote per RFC 4180 when needed. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v)
  if (/^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
const csvRows = (rows: unknown[][]) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n"

export const SECTIONS = ["promises", "findings", "exceptions"] as const
export type Section = (typeof SECTIONS)[number]
export const isSection = (v: unknown): v is Section => (SECTIONS as readonly unknown[]).includes(v)

export function toCsv(data: ReportData, section: Section): string {
  if (section === "promises") {
    return csvRows([
      ["id", "severity", "owner", "enforce", "code_status", "source", "origin"],
      ...data.promises.map((p) => [p.id, p.severity, p.owner ?? "", p.enforce ? "yes" : "no", codeStatus(p), p.source, p.meta?.origin ?? ""]),
    ])
  }
  if (section === "findings") {
    return csvRows([
      ["id", "created_at", "pr_or_ref", "severity", "open", "promises", "approvals", "via"],
      ...(data.findings ?? []).map((f) => [
        f.id, f.createdAt, f.prRef ?? f.ref ?? f.headSha ?? "", f.severity, isOpenFinding(f) ? "yes" : "no",
        f.matches.map((m) => m.promiseId).join(" "), f.approvalState.map((a) => a.status).join(" "), f.via,
      ]),
    ])
  }
  return csvRows([
    ["pr", "promise", "active", "expires_at", "decider_role", "approval_id"],
    ...(data.exceptions ?? []).map((e) => [e.prRef, e.promiseId, e.active ? "yes" : "no", e.expiresAt ?? "", e.deciderRole ?? "", e.approvalId ?? ""]),
  ])
}

const mdCell = (v: unknown) => String(v ?? "")
  .replace(/[\r\n]+/g, " ")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replace(/[\\|[\]*_`~]/g, "\\$&")
function mdTable(head: string[], rows: unknown[][]): string {
  if (rows.length === 0) return "_None._\n"
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`)].join("\n") + "\n"
}

export function toMarkdown(data: ReportData): string {
  const c = data.coverage
  const out: string[] = [
    `# Divina report: ${mdCell(data.label)}`,
    "",
    `Generated ${data.generatedAt}. Source: ${data.mode === "server" ? "Divina server" : "local PROMISES.md"}.`,
    "",
    "## Promise coverage",
    "",
    `- Promises: ${c.total}`,
    `- Anchors confirmed: ${c.confirmed} (${c.confirmedPct}%)`,
    `- Anchors not confirmed: ${c.unconfirmed}`,
    `- No anchors (not visible to the detector): ${c.none}`,
    `- Enforced in CI: ${c.enforced}`,
    "",
    mdTable(["Severity", "Promises"], Object.entries(c.bySeverity)),
    "## Open findings",
    "",
  ]
  if (data.findings === null || data.findingsSummary === null) {
    out.push("_Not available._", "")
  } else {
    const s = data.findingsSummary
    out.push(
      `${s.open} open of ${s.total} findings${data.findingsTruncated ? " (list truncated)" : ""}. A finding is open when it matched promises and no approval on it is approved.`,
      "",
      mdTable(
        ["Reported", "PR or ref", "Severity", "Promises", "Approvals"],
        data.findings.filter(isOpenFinding).map((f) => [
          f.createdAt, f.prRef ?? f.ref ?? f.headSha ?? "", f.severity,
          f.matches.map((m) => m.promiseId).join(", "), f.approvalState.map((a) => a.status).join(", "),
        ]),
      ),
    )
  }
  out.push("## Exceptions", "")
  if (data.exceptions === null) out.push("_Not available._", "")
  else {
    const active = data.exceptions.filter((e) => e.active)
    out.push(
      `${active.length} active of ${data.exceptions.length} checked across ${data.exceptionsChecked} recent pull requests.`,
      "",
      mdTable(["PR", "Promise", "Expires", "Approved by role"], active.map((e) => [e.prRef, e.promiseId, e.expiresAt ?? "", e.deciderRole ?? ""])),
    )
  }
  if (data.notes.length) out.push("## Notes", "", ...data.notes.map((n) => `- ${mdCell(n)}`), "")
  return out.join("\n")
}
