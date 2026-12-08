import { Badge } from "@/components/ui/badge"
import type { CandidateState, Sensitivity, SyncView } from "@/lib/sources"

export function SyncBadge({ view }: { view: SyncView }) {
  const variant = view.state === "failed" ? "destructive" : view.state === "ready" ? "secondary" : "outline"
  return (
    <Badge variant={variant} title={view.detail}>
      {view.label}
    </Badge>
  )
}

export function SensitivityBadge({ value }: { value: Sensitivity }) {
  return <Badge variant={value === "restricted" ? "destructive" : "outline"}>{value}</Badge>
}

export function CandidateStateBadge({ state }: { state: CandidateState }) {
  return <Badge variant={state === "proposed" ? "default" : state === "confirmed" ? "secondary" : "outline"}>{state}</Badge>
}

export function Notice({ notice, error }: { notice?: string; error?: string }) {
  return (
    <>
      {error && <p role="alert" className="mb-4 rounded-md border border-destructive p-3 text-sm">{error}</p>}
      {notice && <p role="status" className="mb-4 rounded-md border p-3 text-sm">{notice}</p>}
    </>
  )
}
