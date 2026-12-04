import { Badge } from "@/components/ui/badge"
import type { CodeStatus } from "@/lib/anchors"
import type { Severity } from "@getdivina/spec"

export function SeverityBadge({ severity }: { severity: Severity }) {
  const variant = severity === "block" ? "destructive" : severity === "review" ? "secondary" : "outline"
  return <Badge variant={variant}>{severity}</Badge>
}

export function EnforceBadge({ enforce }: { enforce?: boolean }) {
  return enforce ? <Badge variant="outline">enforce</Badge> : null
}

export function CodeStatusBadge({ status }: { status: CodeStatus }) {
  if (status === "confirmed") return <Badge variant="secondary">✓ confirmed</Badge>
  if (status === "unconfirmed") return <Badge variant="outline">anchors not confirmed</Badge>
  return <Badge variant="outline">⚠ no anchors</Badge>
}

export function ErrorList({ file, errors }: { file: string; errors: { line: number; message: string }[] }) {
  return (
    <ul className="space-y-1 font-mono text-xs">
      {errors.map((e, i) => (
        <li key={i}>
          {file}:{e.line}: {e.message}
        </li>
      ))}
    </ul>
  )
}
