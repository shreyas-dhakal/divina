import { Section } from "@/components/site/bits"
import { buttonVariants } from "@/components/ui/button"
import { PILOT_URL, REPO_URL } from "@/lib/content"
import { cn } from "@/lib/utils"

export function Pilot() {
  return (
    <Section id="pilot" eyebrow="Join the pilot" title="Want to try it on real promises?">
      <p className="mb-6 max-w-3xl text-muted-foreground">
        We are looking for B2B software teams that sell under enterprise contracts and use coding
        agents. This page collects nothing: the button opens a pre-filled GitHub issue you write and
        submit yourself. Please do not paste contracts or customer data.
      </p>
      <div className="flex flex-wrap gap-3">
        <a href={PILOT_URL} rel="noopener noreferrer" className={cn(buttonVariants({ size: "lg" }))}>
          Open a pilot issue on GitHub
        </a>
        <a href={REPO_URL} rel="noopener noreferrer" className={cn(buttonVariants({ size: "lg", variant: "outline" }))}>
          View the source
        </a>
      </div>
    </Section>
  )
}
