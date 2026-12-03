import Link from "next/link"

import { cn } from "@/lib/utils"

export function Section({
  id,
  title,
  eyebrow,
  children,
  className,
}: {
  id: string
  title: string
  eyebrow?: string
  children: React.ReactNode
  className?: string
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-h`}
      className={cn("scroll-mt-16 border-t py-14 md:py-20", className)}
    >
      <div className="mx-auto w-full max-w-5xl px-4 md:px-6">
        {eyebrow && (
          <p className="mb-2 text-sm font-medium text-muted-foreground">{eyebrow}</p>
        )}
        <h2 id={`${id}-h`} className="mb-6 max-w-3xl text-2xl font-semibold tracking-tight text-balance md:text-3xl">
          {title}
        </h2>
        {children}
      </div>
    </section>
  )
}

/** Scrollable, keyboard-focusable preformatted block. */
export function Code({ children, label }: { children: string; label: string }) {
  return (
    <pre
      tabIndex={0}
      aria-label={label}
      className="overflow-x-auto rounded-lg border bg-muted p-4 font-mono text-[13px] leading-relaxed text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <code>{children}</code>
    </pre>
  )
}

export function TextLink({ href, children }: { href: string; children: React.ReactNode }) {
  const external = href.startsWith("http")
  const cls =
    "underline underline-offset-4 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none rounded-sm"
  return external ? (
    <a href={href} className={cls} rel="noopener noreferrer">
      {children}
    </a>
  ) : (
    <Link href={href} className={cls}>
      {children}
    </Link>
  )
}
