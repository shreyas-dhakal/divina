import { Section, Code } from "@/components/site/bits"
import { TERMINAL_TRANSCRIPT } from "@/lib/content"

export function Terminal() {
  return (
    <Section id="terminal" eyebrow="Real output" title="divina check, on a one-line change">
      <p className="mb-4 max-w-3xl text-muted-foreground">
        This is the actual output of the built CLI in a scratch repository containing the promise
        above. Someone changes <code className="font-mono text-foreground">refundWindowDays</code>{" "}
        from 30 to 14. The detector says the change <em>touches</em> the promise and why. It does not
        decide whether the promise is broken: your agent or a reviewer does.
      </p>
      <Code label="Terminal transcript of divina check">{TERMINAL_TRANSCRIPT}</Code>
    </Section>
  )
}
