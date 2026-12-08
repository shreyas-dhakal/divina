"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"

import { cn } from "cn"

const items: [href: string, name: string][] = [
  ["/promises", "Promises"],
  ["/findings", "Findings"],
  ["/approvals", "Approvals"],
  ["/sources", "Sources"],
  ["/reports", "Report"],
  ["/settings", "Settings"],
]

/** The main navigation, with the current section marked (aria-current + accent background). */
export function NavLinks() {
  const pathname = usePathname() ?? ""
  return (
    <nav aria-label="Main" className="flex flex-row flex-wrap gap-1 md:flex-col">
      {items.map(([href, name]) => {
        const active = pathname === href || pathname.startsWith(`${href}/`)
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
              active
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground"
            )}
          >
            {name}
          </Link>
        )
      })}
    </nav>
  )
}
