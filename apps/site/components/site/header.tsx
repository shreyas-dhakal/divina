import Link from "next/link"

import { ThemeToggle } from "@/components/site/theme-toggle"
import { REPO_URL } from "@/lib/content"

const link =
  "rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"

export function Header() {
  return (
    <header className="sticky top-0 z-10 border-b bg-background/90 backdrop-blur">
      <div className="mx-auto flex h-14 w-full max-w-5xl items-center justify-between gap-2 px-4 md:px-6">
        <Link href="/" className="rounded-md text-base font-semibold tracking-tight focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          Divina
        </Link>
        <nav aria-label="Main" className="flex items-center gap-1">
          <Link href="/#how" className={`${link} hidden sm:inline-block`}>How it works</Link>
          <Link href="/docs" className={link}>Docs</Link>
          <a href={REPO_URL} className={link} rel="noopener noreferrer">GitHub</a>
          <ThemeToggle />
        </nav>
      </div>
    </header>
  )
}
