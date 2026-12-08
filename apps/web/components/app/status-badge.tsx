import { Badge } from "@/components/ui/badge"
import { explainErrorCode, statusInfo } from "@/lib/connector-status"

/** Status as a symbol and a word, so it never depends on colour. A failure carries its reason in words. */
export function StatusBadge({ status, errorCode }: { status: string | null; errorCode?: string | null }) {
  const s = statusInfo(status)
  const variant = s.tone === "bad" ? "destructive" : s.tone === "good" ? "secondary" : s.tone === "active" ? "default" : "outline"
  return (
    <div className="space-y-1">
      <Badge variant={variant}>
        <span aria-hidden="true">{s.symbol}</span>
        {s.label}
      </Badge>
      {status === "failed" && errorCode && (
        <p className="text-xs text-muted-foreground">
          {explainErrorCode(errorCode)} <span className="font-mono">({errorCode})</span>
        </p>
      )}
    </div>
  )
}
