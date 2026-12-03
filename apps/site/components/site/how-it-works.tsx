import { Section } from "@/components/site/bits"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"

const steps = [
  {
    t: "Inner loop",
    d: "The agent writes a change. The detector checks it against every promise it touches. If code breaks a promise, the agent gets the promise, its source and why it matched, fixes its code, and the loop repeats until clean.",
  },
  {
    t: "Outer loop",
    d: "A clean change merges and ships. In the full design, support tickets, calls and complaints that follow become evidence the next check reads. That needs the hosted server and importers, which are not built yet.",
  },
  {
    t: "The human branch",
    d: "When a change conflicts with a promise on purpose, such as a new pricing decision against an old contract, the agent must not “fix” it. It stops, names the owner (legal, product, sales) and escalates.",
  },
  {
    t: "Before the code, too",
    d: "The same promises reach the agent over MCP before it writes, which is cheaper than catching problems later. A GitHub Action runs the same detector on the pull request.",
  },
]

export function HowItWorks() {
  return (
    <Section id="how" eyebrow="How it works" title="The check sits between the coding agent and the merge">
      <ol className="grid gap-4 md:grid-cols-2">
        {steps.map((s, i) => (
          <li key={s.t}>
            <Card className="h-full">
              <CardHeader>
                <CardTitle>
                  <span className="mr-2 text-muted-foreground">{i + 1}.</span>
                  {s.t}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-sm text-muted-foreground">{s.d}</CardContent>
            </Card>
          </li>
        ))}
      </ol>
      <p className="mt-6 max-w-3xl text-sm text-muted-foreground">
        Flag by default: blocking is opt-in per promise. The detector is deterministic and there is no
        model inside the open-source core; your coding agent does the judging.
      </p>
    </Section>
  )
}
