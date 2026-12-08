import Link from "next/link"

import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { Finding, FindingImpact, FindingReason, FindingSeverity } from "@/lib/review/api"
import { SEVERITIES, withParams } from "@/lib/review/view"
import { cn } from "@/lib/utils"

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
      <form action="/findings" className="flex flex-wrap items-center gap-2" aria-label="Filter findings">
        {active.severity && <input type="hidden" name="severity" value={active.severity} />}
        {active.pr_ref && <input type="hidden" name="pr_ref" value={active.pr_ref} />}
        <Input
          name="repo" aria-label="Repository" defaultValue={active.repo ?? ""} placeholder="owner/name"
          className="w-full sm:w-48"
        />
        <Input
          name="promise" aria-label="Promise id" defaultValue={active.promise ?? ""} placeholder="promise id"
          className="w-full sm:w-48"
        />
        <Button type="submit" variant="outline">Filter</Button>
        {(active.repo || active.promise || active.severity || active.pr_ref) && (
          <Link href="/findings" className={buttonVariants({ variant: "ghost", className: "text-muted-foreground" })}>Clear</Link>
        )}
      </form>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Severity">
        {[undefined, ...SEVERITIES].map((s) => (
          <Link
            key={s ?? "all"} href={link(s)} aria-current={active.severity === s ? "true" : undefined}
            className={cn(buttonVariants({
              variant: active.severity === s ? "secondary" : "ghost",
              size: "sm",
              className: active.severity === s ? "bg-accent text-accent-foreground" : "text-muted-foreground",
            }))}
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
    <ul className="divide-y border-t text-sm">
      {reasons.map((r, i) => (
        <li key={i} className="space-y-1 py-3 last:pb-0">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{r.kind}</Badge>
            <span className="font-mono text-xs wrap-anywhere">{r.path}</span>
          </div>
          <div className="text-xs text-muted-foreground">
            Anchor: <span className="font-mono wrap-anywhere">{r.anchor}</span>
          </div>
          {r.excerpt && <pre className="mt-2 rounded-md bg-muted p-3 font-mono text-xs wrap-anywhere whitespace-pre-wrap">{r.excerpt}</pre>}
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
    <Table aria-label="Impact by promise">
      <TableHeader>
        <TableRow>
          <TableHead scope="col">Promise</TableHead>
          <TableHead scope="col" className="text-right whitespace-normal">Accounts in scope</TableHead>
          <TableHead scope="col" className="text-right">Conflicting</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {impact.promises.map((p) => (
          <TableRow key={p.id}>
            <TableCell className="align-top font-mono text-xs wrap-anywhere whitespace-normal">{p.id}</TableCell>
            <TableCell className="text-right align-top tabular-nums">{String(p.accounts.inScope ?? "hidden")}</TableCell>
            <TableCell className="text-right align-top wrap-anywhere whitespace-normal tabular-nums">
              {String(p.conflicting.count ?? "hidden")}
              {p.warnings.length > 0 && <div className="text-xs text-muted-foreground">{p.warnings.join("; ")}</div>}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
