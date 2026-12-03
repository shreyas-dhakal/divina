# Design-partner pilot plan

Status: plan, not yet run. Nothing here is evidence. Source of truth: [`divina concept.md`](../../divina%20concept.md) (open questions, first market) and [`docs/hosted/design.md`](../hosted/design.md) sections 8 and 11.

Companion docs: [discovery interview](discovery-interview.md), [data handling](data-handling.md), [metrics](metrics.md), [outreach](outreach.md).

## 1. Goal

Learn, with 3 to 5 design partners over 4 weeks each, the answers to the four open questions the concept names. We are not selling and we are not proving accuracy at scale. Success is a clear answer per question, including "no".

## 2. What exists today (and what a pilot may promise)

| Exists today (promise this) | Not built (never promise this) |
| --- | --- |
| `PROMISES.md` format, parser, validator | Hosted server, login, shared catalogue with editing |
| Deterministic detector (files, symbols, config keys, literals) | Importers (contracts, terms, tickets, CRM into promises) |
| CLI: `init`, `validate`, `list`, `check` | Affected-account counts in findings |
| MCP server (five tools), agent skill for Claude Code, Codex, Cursor | Weekly "promises protected" report |
| GitHub Action: PR comment; blocking only with `severity: block` + `enforce: true` | Approval routing, audit trail, SSO, self-hosting |
| Web catalogue (`apps/web`): read-only view of one local `PROMISES.md` | npm packages: **not published**; pilots install from source |

Because importers are not built, **we write the first promises with the partner by hand** from public pages (terms of service, refund policy, SLA page, DPA) and clauses they choose to paste. That is part of what we measure.

## 3. What we want to learn

| # | Question (from the concept) | Falsifiable hypothesis | What would change the plan |
| --- | --- | --- | --- |
| Q1 | Who pays first: engineering leadership, or customer success / compliance? | At least half of partners name a budget owner outside engineering, or the first person to ask for a shared view is not an engineer. | If engineering leads name themselves as the payer in most partners: build the PR check and tokens first, delay the business views (design M5). If non-engineers: move the inbox and weekly report earlier. If nobody names a payer: stop and rethink the buyer before building hosted. |
| Q2 | Which promise source matters most: terms, contracts, sales calls, support tickets? | In each partner's first 10 promises, public terms and SLAs are the majority and the ones they say they most fear breaking. | If contracts or sales-call promises dominate and public terms are an afterthought: the importer order in design D8 (documents first) changes. If tickets dominate: advise-only value matters more than blocking. |
| Q3 | Where is the line between block and advise? | Partners will turn on `enforce: true` for few promises (at most 1 in 4), and only for contract or compliance promises. | If most partners enforce nothing: blocking is not the selling point, so lead with flagging. If they want to enforce many: the false-alarm bar is higher than we assume. If a flag they judged false was enforced: revisit before anything else. |
| Q4 | Will companies share contracts and customer data with a young company? | Fewer than half of partners will share a non-public contract or an account list during the pilot, even under NDA. | If most do: the hosted design can lean on uploads. If none do (likely): self-hosted and public-documents-first become the default, and the cloud importers move later. Record the stated reason; it decides the security work. |

A "no" to a hypothesis is a result. Write it down the same day.

## 4. Ideal pilot profile

From the concept's first market: B2B software companies that sell to enterprises.

- Custom contract terms, SLAs, or sales-call commitments exist, and at least some map to code (refund or cancellation windows, retention periods, rate or usage limits, uptime or notification timers, data-region or deletion rules).
- Engineers already use a coding agent (Claude Code, Codex or Cursor) on the repo, and the repo is on GitHub (the Action and export assume it).
- 10 to 200 engineers; one person with authority over both the repo and the promises (a CTO, head of engineering, or a product/compliance lead who can pull in engineering).
- A recent incident, near miss, or audit question about a broken promise (we ask in discovery).
- Will give 30 minutes a week and one named engineer.

Poor fit: no contracts to speak of, no coding agents, repos not on GitHub, or a team that wants a finished product now. Regulated fintech and insurance are the concept's second market: take one only if it arrives warm, and do not widen the profile for it.

## 5. Four-week structure

| Week | Partner does | We do | We measure |
| --- | --- | --- | --- |
| 0 (before) | 30-minute discovery call ([script](discovery-interview.md)); sign a one-page agreement stating the [data handling](data-handling.md) terms | Fill the partner's row in the [metrics sheet](metrics.md); pick 5 to 10 candidate promises from public pages | Answers to Q1 to Q4 as stated before they have used anything |
| 1 | Clone and build from source; install the skill and MCP; confirm 5 to 10 promises we drafted; add anchors with us on a call | Draft `PROMISES.md` from public documents; run `divina validate`; pair on anchors; set up the Action in flag-only mode | Promises written; time from kickoff to first flag; setup problems |
| 2 | Work normally. Agents and PRs run with the Action on. Mark each flag: useful, noise, or unsure | Watch flags (with permission, in a shared channel or weekly export of the PR comments); fix anchors that caused noise | Flags; false alarms as judged by the partner; agent-fix vs human-call outcomes |
| 3 | Decide which promises, if any, to set `severity: block` + `enforce: true`. Show the read-only web catalogue to a non-engineer (legal, CS, product) | Run the catalogue on a laptop screenshare; note who asks for what; offer, do not push, one non-public clause pasted by hand | Who opened what; enforce choices and reasons; data-sharing behaviour (Q4) |
| 4 | 30-minute wrap-up with the budget owner if different from the sponsor; honest answers to the four questions again | Compare week 0 answers with week 4 behaviour; write a one-page result; agree on next step or stop | Success and kill criteria below; whether they would keep using it |

## 6. Success and kill criteria

Per pilot, set at kickoff and not changed afterwards.

**Success (any partner):**
- At least 5 promises written and still in the file at week 4.
- At least one flag the partner judged useful (they would want it again), and at least one real agent-fix or human-call outcome recorded.
- False alarms at most one third of flags as the partner judges them, after one round of anchor fixes. (This threshold is a starting guess, not a benchmark; revise it with the first two pilots.)
- Partner still runs the Action at week 4 without us asking.

**Kill or rethink (whole programme), after 3 completed pilots:**
- Fewer than 2 of 3 had a useful flag: the detector is not finding what matters. Look at anchors and source type before more outreach.
- Most flags were noise even after anchor fixes: stop adding features, fix precision.
- No partner can name who would pay or what they would pay for: stop hosted work; the open-source tool stays.
- Fewer than half will run it on their real repo: the setup cost (source install, hand-written promises) is the blocker, not the idea.

## 7. What the partner gets

- Free use of everything above, with our hands-on setup, for the 4 weeks.
- Promises drafted for them from their public documents, in a format they own (`PROMISES.md` in their repo). Nothing locks them in.
- A one-page result report: which changes touched which promises, and what happened.
- Their say in what we build next. No obligation to buy, no exclusivity, no payment now.
- If a hosted tier ships, first look. **No price is offered.** Any number discussed is a hypothesis labelled as one; the pricing hypotheses H1 to H4 in design section 8 are the ones we may test, and only as questions.
- We ask in return: the weekly 30 minutes, honest labels on flags, and permission to describe results anonymously unless they say otherwise.

## 8. Risks to the pilot itself

- **Hand-drafted promises flatter us.** Partners may only see what we chose to write. Mitigation: they pick at least half the promises themselves.
- **Anchors we write ourselves are not the product experience.** Importers do not exist; say so, and record time spent on anchors.
- **Small sample.** Three to five companies cannot settle market size. They can falsify specific hypotheses.
- **Polite partners.** Compare what they say in week 0 with what they do (who opened what, what they enforced).
