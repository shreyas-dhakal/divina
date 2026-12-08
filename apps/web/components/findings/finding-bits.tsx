import Link from "next/link"

import { Badge } from "@/components/ui/badge"
import type { Finding, FindingImpact, FindingReason, FindingSeverity } from "@/lib/review/api"
import { SEVERITIES, withParams } from "@/lib/review/view"

export function FindingSeverityBadge({ severity }: { severity: FindingSeverity }) {
  const variant = severity === "block" ? "destructive" : severity === "review" ? "secondary" : "outline"
  return <Badge variant={variant}>{severity}</Badge>
}

/** Where the change came from: the pull request when there is one, else the ref or commit. */
export function findingSubject(f: Pick<Finding, "prRef" | "ref" | "headSha" | "repo">): string {
  return f.prRef ?? [f.repo, f.ref ?? f.headSha?.slice(0, 12)].filter(Boolean).join(" @ ") ?? "-"
}

export function FindingFilterBar({ active }: { active: { severity?: string; repo?: string; promise?: string; pr_ref?: string } }) {
  const link = (severity?: string) => withParams("/findings", { ...active, severity })
  return (
    <div className="mb-4 space-y-3">
      <form action="/findings" className="flex flex-wrap items-center gap-2">
        {active.severity && <input type="hidden" name="severity" value={active.severity} />}
        {active.pr_ref && <input type="hidden" name="pr_ref" value={active.pr_ref} />}
        <input
          name="repo" aria-label="Repository" defaultValue={active.repo ?? ""} placeholder="owner/name"
          className="h-8 w-48 rounded-lg border bg-transparent px-2.5 text-sm"
        />
        <input
          name="promise" aria-label="Promise id" defaultValue={active.promise ?? ""} placeholder="promise id"
          className="h-8 w-48 rounded-lg border bg-transparent px-2.5 text-sm"
        />
        <button type="submit" className="h-8 rounded-lg border bg-secondary px-3 text-sm">Filter</button>
        {(active.repo || active.promise || active.severity || active.pr_ref) && (
          <Link href="/findings" className="text-sm text-muted-foreground underline-offset-4 hover:underline">Clear</Link>
        )}
      </form>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Severity">
        {[undefined, ...SEVERITIES].map((s) => (
          <Link
            key={s ?? "all"} href={link(s)} aria-current={active.severity === s ? "true" : undefined}
            className={`rounded-md border px-2.5 py-1 text-sm ${active.severity === s ? "bg-secondary font-medium" : "hover:bg-accent"}`}
          >
            {s ?? "All"}
          </Link>
        ))}
      </div>
    </div>
  )
}

export function ReasonList({ reasons }: { reasons: FindingReason[] }) {
  if (reasons.length === 0) return <p className="text-sm text-muted-foreground">No evidence recorded for this promise.</p>
  return (
    <ul className="space-y-2 text-sm">
      {reasons.map((r, i) => (
        <li key={i} className="rounded-md border p-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{r.kind}</Badge>
            <span className="font-mono text-xs break-all">{r.path}</span>
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            Anchor: <span className="font-mono break-all">{r.anchor}</span>
          </div>
          {r.excerpt && <pre className="mt-1 overflow-x-auto rounded bg-muted p-1.5 font-mono text-xs whitespace-pre-wrap">{r.excerpt}</pre>}
        </li>
      ))}
    </ul>
  )
}

export function ImpactView({ impact }: { impact: FindingImpact | null | undefined }) {
  if (impact === undefined) return <p className="text-sm text-muted-foreground">This credential cannot read impact.</p>
  if (impact === null) return <p className="text-sm text-muted-foreground">No impact recorded.</p>
  if (impact.mode === "link-only") {
    return <p className="text-sm text-muted-foreground">This project shows impact as a link only. It is not computed here.</p>
  }
  if (impact.promises.length === 0) return <p className="text-sm text-muted-foreground">No promises matched, so no impact.</p>
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-muted-foreground">
          <th className="py-1 pr-3 font-normal">Promise</th>
          <th className="py-1 pr-3 font-normal">Accounts in scope</th>
          <th className="py-1 font-normal">Conflicting</th>
        </tr>
      </thead>
      <tbody>
        {impact.promises.map((p) => (
          <tr key={p.id} className="border-t align-top">
            <td className="py-1 pr-3 font-mono text-xs">{p.id}</td>
            <td className="py-1 pr-3">{String(p.accounts.inScope ?? "hidden")}</td>
            <td className="py-1">
              {String(p.conflicting.count ?? "hidden")}
              {p.warnings.length > 0 && <div className="text-xs text-muted-foreground">{p.warnings.join("; ")}</div>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
