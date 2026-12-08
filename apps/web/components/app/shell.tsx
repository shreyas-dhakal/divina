import { logout } from "@/app/actions"
import { NavLinks } from "@/components/app/nav-links"
import { Button } from "@/components/ui/button"
import { config, getSession } from "@/lib/server-session"

export async function Shell({ children }: { children: React.ReactNode }) {
  const cfg = config()
  const server = cfg.ok && cfg.config.mode === "server"
  const session = cfg.ok ? await getSession(cfg.config) : null
  return (
    <div className="flex min-h-svh flex-col md:flex-row">
      <aside className="flex flex-col gap-6 border-b bg-sidebar p-4 text-sidebar-foreground md:sticky md:top-0 md:h-svh md:w-60 md:shrink-0 md:border-r md:border-b-0 md:p-5">
        <div className="px-3 text-base font-semibold tracking-tight">Divina</div>
        <NavLinks />
        <div className="mt-auto space-y-3">
          <p role="status" className="px-3 text-xs leading-snug text-muted-foreground">
            {server
              ? "Interim sign-in: an admin API token is exchanged once for a server-side human session. Single sign-on is not built yet."
              : "Local preview: reading PROMISES.md from disk, no server, no sign-in"}
          </p>
          {session && (
            <form action={logout} className="px-3">
              <input type="hidden" name="csrf" value={session.csrf} />
              <Button type="submit" variant="outline" size="sm">Sign out</Button>
            </form>
          )}
        </div>
      </aside>
      <main className="min-w-0 flex-1 px-4 py-8 md:px-10 md:py-10">
        <div className="mx-auto w-full max-w-6xl">{children}</div>
      </main>
    </div>
  )
}
