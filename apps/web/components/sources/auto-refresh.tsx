"use client"

import { useRouter } from "next/navigation"
import { useEffect } from "react"

/** Re-renders the server component every few seconds while an extraction is queued or running. */
export function AutoRefresh({ active, everyMs = 3000 }: { active: boolean; everyMs?: number }) {
  const router = useRouter()
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => router.refresh(), everyMs)
    return () => clearInterval(t)
  }, [active, everyMs, router])
  return active ? (
    <p role="status" className="mb-4 text-sm text-muted-foreground">
      Extraction in progress. This page refreshes on its own.
    </p>
  ) : null
}
