import { Section, TextLink } from "@/components/site/bits"

export function Problem() {
  return (
    <Section id="problem" eyebrow="The problem" title="Code is cheap to write and expensive to check, and no check looks at the business">
      <div className="grid max-w-3xl gap-4 text-muted-foreground">
        <p>
          Coding agents now write much of the code, and review tools check whether that code is well
          built. Nothing checks whether it keeps the company&apos;s promises: contract terms, refund
          windows, SLAs, data-retention rules, commitments made on sales calls. The pull request shows
          only a diff, so engineers, and now coding agents, make business decisions blind.
        </p>
        <p>
          A concrete case: a ticket says &ldquo;change the refund window to 14 days&rdquo;. The code
          matches the ticket and every existing check passes. Meanwhile the change breaks section 4.2
          of the terms of service.
        </p>
        <p>
          In a June 2026 New Relic survey, 62% of tech leaders said their teams often ship
          AI-generated code without line-by-line review (via{" "}
          <TextLink href="https://coderabbit.ai/blog/coderabbit-100-million-arr">CodeRabbit</TextLink>
          ). 49% of developers spend 4+ hours a week reviewing AI output (
          <TextLink href="https://www.atlassian.com/teams/software-development/state-of-developer-experience-2026">Atlassian, 2026</TextLink>
          ).
        </p>
      </div>
    </Section>
  )
}
