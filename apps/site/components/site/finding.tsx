import { Section, Code } from "@/components/site/bits"
import { Badge } from "@/components/ui/badge"
import { FINDING_EXAMPLE } from "@/lib/content"

export function Finding() {
  return (
    <Section id="finding" eyebrow="What a finding looks like" title="Findings lead with people and promises, not code style">
      <div className="mb-4 flex items-center gap-2">
        <Badge variant="secondary">Illustrative</Badge>
        <span className="text-sm text-muted-foreground">
          A design sketch from the concept, not output of today&apos;s CLI.
        </span>
      </div>
      <Code label="Illustrative finding comment on a pull request">{FINDING_EXAMPLE}</Code>
      <ul className="mt-6 grid max-w-3xl list-disc gap-2 pl-5 text-sm text-muted-foreground">
        <li><strong className="text-foreground">Agent fix or human decision.</strong> If code doesn&apos;t match a promise, the agent fixes it. If the promise itself conflicts with a new decision, a person decides.</li>
        <li><strong className="text-foreground">Sources carry different weight.</strong> Contracts and compliance rules can block a merge. Feedback and meeting notes only advise.</li>
        <li><strong className="text-foreground">Every claim has a source.</strong> Each finding cites the clause, call or ticket behind it.</li>
      </ul>
      <p className="mt-4 max-w-3xl text-sm text-muted-foreground">
        Today&apos;s open-source checker reports which promises a change touches, with source, owner
        and why it matched (see the real output below). Customer counts, sales calls and support
        tickets need the planned hosted server and importers.
      </p>
    </Section>
  )
}
