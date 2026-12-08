import Link from "next/link"

import { logout } from "@/app/actions"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { config, getSession } from "@/lib/server-session"

const soon: string[] = []

export async function Shell({ children }: { children: React.ReactNode }) {
  const cfg = config()
  const server = cfg.ok && cfg.config.mode === "server"
  const session = cfg.ok ? await getSession(cfg.config) : null
  return (
    <div className="flex min-h-svh flex-col">
      <div role="status" className="border-b bg-muted px-4 py-1.5 text-center text-xs text-muted-foreground">
        {server
          ? "Interim sign-in: an admin API token is exchanged once for a server-side human session. Single sign-on is not built yet."
          : "Local preview: reading PROMISES.md from disk, no server, no sign-in"}
      </div>
      <div className="flex flex-1 flex-col md:flex-row">
        <aside className="border-b p-4 md:w-56 md:shrink-0 md:border-r md:border-b-0">
          <div className="mb-4 text-sm font-semibold tracking-tight">Divina</div>
          <nav aria-label="Main" className="flex flex-row flex-wrap gap-1 md:flex-col">
            <Link href="/promises" className="rounded-md px-2 py-1.5 text-sm font-medium hover:bg-accent hover:text-accent-foreground">
              Promises
            </Link>
            {[
              ["/findings", "Findings"],
              ["/approvals", "Approvals"],
            ].map(([href, name]) => (
              <Link key={href} href={href!} className="rounded-md px-2 py-1.5 text-sm font-medium hover:bg-accent hover:text-accent-foreground">
                {name}
              </Link>
            ))}
            <Link href="/sources" className="rounded-md px-2 py-1.5 text-sm font-medium hover:bg-accent hover:text-accent-foreground">
              Sources
            </Link>
            <Link href="/reports" className="rounded-md px-2 py-1.5 text-sm font-medium hover:bg-accent hover:text-accent-foreground">
              Report
            </Link>
            {soon.map((name) => (
              <span
                key={name}
                aria-disabled="true"
                className="flex cursor-not-allowed items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground"
              >
                {name}
                <Badge variant="outline" className="text-[10px]">
                  coming soon
                </Badge>
              </span>
            ))}
            <Link href="/settings" className="rounded-md px-2 py-1.5 text-sm font-medium hover:bg-accent hover:text-accent-foreground">
              Settings
            </Link>
          </nav>
          {session && (
            <form action={logout} className="mt-4">
              <input type="hidden" name="csrf" value={session.csrf} />
              <Button type="submit" variant="outline" size="sm">Sign out</Button>
            </form>
          )}
        </aside>
        <main className="min-w-0 flex-1 p-4 md:p-6">{children}</main>
      </div>
    </div>
  )
}
