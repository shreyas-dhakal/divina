import { Section, Code, TextLink } from "@/components/site/bits"
import { QUICKSTART_SNIPPET } from "@/lib/content"

export function QuickStart() {
  return (
    <Section id="quickstart" eyebrow="Quick start" title="From source, in about five minutes">
      <p className="mb-4 max-w-3xl text-muted-foreground">
        Nothing is published to npm yet, so today you build from source (Node 20+ and pnpm 12).
      </p>
      <Code label="Quick start commands">{QUICKSTART_SNIPPET}</Code>
      <p className="mt-4 max-w-3xl text-sm text-muted-foreground">
        Then register the MCP server, install the agent skill and add the GitHub Action: the{" "}
        <TextLink href="/docs#quickstart">full walk-through</TextLink> covers each step.
      </p>
    </Section>
  )
}
