import { Section } from "@/components/site/bits"
import { Badge } from "@/components/ui/badge"
import { PLANNED, WORKS_TODAY } from "@/lib/content"

export function Status() {
  return (
    <Section id="status" eyebrow="Honest status" title="The open-source checker works today. The hosted server is in development.">
      <p className="mb-6 max-w-3xl text-muted-foreground">
        Nothing is published to npm yet.
      </p>
      <div className="grid gap-6 md:grid-cols-2">
        <div>
          <Badge className="mb-3">Works today</Badge>
          <ul className="grid list-disc gap-2 pl-5 text-sm">{WORKS_TODAY.map((x) => <li key={x}>{x}</li>)}</ul>
        </div>
        <div>
          <Badge variant="outline" className="mb-3">Planned, not built</Badge>
          <ul className="grid list-disc gap-2 pl-5 text-sm text-muted-foreground">{PLANNED.map((x) => <li key={x}>{x}</li>)}</ul>
        </div>
      </div>
    </Section>
  )
}
