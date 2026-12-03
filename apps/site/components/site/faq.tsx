import { Section } from "@/components/site/bits"
import { FAQ } from "@/lib/content"

export function Faq() {
  return (
    <Section id="faq" eyebrow="FAQ" title="Questions">
      <div className="grid max-w-3xl gap-3">
        {FAQ.map((f) => (
          <details key={f.q} className="group rounded-lg border p-4 open:bg-muted/40">
            <summary className="cursor-pointer rounded-sm font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
              {f.q}
            </summary>
            <p className="mt-3 text-sm text-muted-foreground">{f.a}</p>
          </details>
        ))}
      </div>
    </Section>
  )
}
