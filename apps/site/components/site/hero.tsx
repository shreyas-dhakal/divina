import { buttonVariants } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { PILOT_URL } from "@/lib/content"
import { cn } from "@/lib/utils"

export function Hero() {
  return (
    <section aria-labelledby="hero-h" className="py-16 md:py-24">
      <div className="mx-auto w-full max-w-5xl px-4 md:px-6">
        <Badge variant="outline" className="mb-5">Early, open source (v0)</Badge>
        <h1 id="hero-h" className="max-w-3xl text-4xl font-semibold tracking-tight text-balance md:text-6xl">
          Code review checks the code. We check the customer.
        </h1>
        <p className="mt-6 max-w-2xl text-lg text-muted-foreground text-pretty">
          Divina checks every code change against what your company has promised its customers and
          regulators, before it merges. An open-source promise format and a local checker that plugs
          into any coding agent.
        </p>
        <div className="mt-8 flex flex-wrap gap-3">
          <a href="#quickstart" className={cn(buttonVariants({ size: "lg" }))}>Quick start</a>
          <a href={PILOT_URL} rel="noopener noreferrer" className={cn(buttonVariants({ size: "lg", variant: "outline" }))}>
            Join the pilot
          </a>
        </div>
      </div>
    </section>
  )
}
