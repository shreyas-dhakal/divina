import Link from "next/link"

import { Badge } from "@/components/ui/badge"

const soon = ["Findings", "Approvals", "Sources", "Report", "Settings"]

export function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-svh flex-col">
      <div
        role="status"
        className="border-b bg-muted px-4 py-1.5 text-center text-xs text-muted-foreground"
      >
        Read-only preview: reading PROMISES.md from disk, no server yet
      </div>
      <div className="flex flex-1 flex-col md:flex-row">
        <aside className="border-b p-4 md:w-56 md:shrink-0 md:border-r md:border-b-0">
          <div className="mb-4 text-sm font-semibold tracking-tight">Divina</div>
          <nav aria-label="Main" className="flex flex-row flex-wrap gap-1 md:flex-col">
            <Link
              href="/promises"
              className="rounded-md bg-accent px-2 py-1.5 text-sm font-medium text-accent-foreground"
            >
              Promises
            </Link>
            {soon.map((name) => (
              <span
                key={name}
                aria-disabled="true"
                className="flex cursor-not-allowed items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground/70"
              >
                {name}
                <Badge variant="outline" className="text-[10px]">
                  coming soon
                </Badge>
              </span>
            ))}
          </nav>
        </aside>
        <main className="min-w-0 flex-1 p-4 md:p-6">{children}</main>
      </div>
    </div>
  )
}
