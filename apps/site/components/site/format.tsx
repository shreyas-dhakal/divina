import { Section, Code, TextLink } from "@/components/site/bits"
import { ANCHORS, PROMISES_SNIPPET } from "@/lib/content"

export function Format() {
  return (
    <Section id="format" eyebrow="The open-source format" title="A PROMISES.md file lists what your software commits to">
      <p className="mb-6 max-w-3xl text-muted-foreground">
        Unlike generic rule files, every promise carries its source, its scope, structured values and
        a severity, plus anchors that tie it to code. The format is v0: expect additive changes until
        it is declared stable.
      </p>
      <div className="grid gap-6 lg:grid-cols-2">
        <Code label="PROMISES.md example">{PROMISES_SNIPPET}</Code>
        <div>
          <h3 className="mb-3 font-medium">Anchors tell the detector where a promise lives</h3>
          <dl className="grid gap-3 text-sm">
            {ANCHORS.map((a) => (
              <div key={a.name}>
                <dt className="font-mono text-foreground">{a.name}</dt>
                <dd className="text-muted-foreground">{a.matches}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-4 text-sm text-muted-foreground">
            A literal anchor reads <code className="font-mono text-foreground">{"<text> [near <word>|<word>…] [in <glob>]"}</code>,
            so a bare <code className="font-mono text-foreground">30</code> only counts where it sits
            near a refund word inside the billing code. Full reference in the{" "}
            <TextLink href="/docs#format">format docs</TextLink>.
          </p>
        </div>
      </div>
    </Section>
  )
}
