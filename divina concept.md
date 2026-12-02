# Promise checking for AI-written code: concept

Dec 2, 2026 · @Shreyas

## Summary

A promise checker for AI-written code: every code change is checked against what the company has promised its customers and regulators, before it merges.

Coding agents now write much of the code, and review tools check whether that code is well built. Nothing checks whether it keeps the company's promises: contract terms, refund windows, SLAs, data-retention rules, commitments made on sales calls. This product reads those promises from where they live and flags any change that breaks one, naming the customers it affects.

- **Positioning:** Code review checks the code. We check the customer.
- **Form:** an open-source promise format and local checker that plugs into any coding agent, plus a paid shared server where a company keeps its promises.
- **Gap:** others check code against tickets, or store contract commitments. Nobody connects promises to code at the moment of change.

## The problem

Code is now cheap to write and expensive to check, and no check looks at the business. In a June 2026 New Relic survey, 62% of tech leaders said their teams often ship AI-generated code without line-by-line review ([CodeRabbit](https://coderabbit.ai/blog/coderabbit-100-million-arr)). 49% of developers spend 4+ hours a week reviewing AI output ([Atlassian, 2026](https://www.atlassian.com/teams/software-development/state-of-developer-experience-2026)).

The business isn't in front of whoever makes the change. Promises live in contracts, the CRM, support tickets, sales calls, Slack and people's heads. The pull request shows only a diff, so engineers, and now coding agents, make business decisions blind.

A concrete case: a ticket says "change the refund window to 14 days". The code matches the ticket and every existing check passes. Meanwhile the change breaks section 4.2 of the terms of service, three enterprise contracts and a promise made to one account on a sales call.

Agile already has the right ideas, but they are human rituals at human speed, and they check a narrower question.

| Agile practice | What it checks | Where it breaks with coding agents |
| --- | --- | --- |
| Acceptance criteria | Did we build this story? | Knows the current ticket, not every promise elsewhere |
| Definition of done | Did the team follow its checklist? | Someone has to tick it on every change |
| Product owner | Is this what customers need? | One person can't read 50 agent pull requests a day |
| Sprint review | Do stakeholders like what shipped? | Happens every two weeks, after the merge |

Agile asks: did we build what the story said? This product asks: did this change break anything we already promised anyone?

## How it works

The review sits between the coding agent and the merge, and what customers do after a release feeds back into what it checks.

&#91;embedded content: the loop · agent, review, ship, customers\]

Two loops meet at the review: the agent fixes what breaks a promise, and customer reactions after a release become new evidence for the next check.

- **Inner loop.** The agent writes a change and opens a pull request. The review checks it against every promise it touches; if code breaks one, the agent gets a specific fix and the loop repeats until clean.
- **Outer loop.** A clean change merges and ships. Support tickets, calls and complaints that follow become evidence the next review reads.
- **The human branch.** When a change conflicts with a promise on purpose, such as a new pricing decision against an old contract, the agent must not "fix" it. The review stops and routes it to product, legal or sales.
- **Before the code, too.** The same promises reach the agent through MCP before it writes, which is cheaper than catching problems later. The pull-request check stays the product because its value can be counted.

## What a finding looks like

Every finding leads with people and promises, not code style. An illustrative comment on an agent's pull request:

```text
PR #912: refund window 30 → 14 days (written by coding agent)

Affects 412 annual customers. 3 have contracts saying 30 days.

✗ BLOCK   Conflicts with Terms §4.2 and 3 enterprise contracts (30 days)
⚠ REVIEW  Sales call with Acme, 12 Nov: promised 30 days on annual plans
⚠ REVIEW  7 support tickets last month asked for longer refunds
✓ OK      Matches #billing decision, 28 Nov: 14 days for monthly plans

→ Agent fix:  apply 14 days to monthly plans only; keep 30 for annual;
              update test_refunds.py
→ Human call: changing annual terms needs legal sign-off
```

Four rules shape every finding:

- **Agent fix or human decision.** If code doesn't match a promise, the agent fixes it. If the promise itself conflicts with a new decision, a person decides.
- **Sources carry different weight.** Contracts and compliance rules can block a merge. Customer feedback and meeting notes only advise, so the reviewer never cries wolf.
- **Written for agents to act on.** Specific fixes, the files involved, and tests that fail until the fix is in.
- **Every claim has a source.** Each line links to the clause, call or ticket behind it, with a confidence level.

## Who it's for

Two sides of the company use it, and both can pay for it. The people who feel the pain (customer success, product, sales, compliance) are not the people who own the pull request (engineering), so each side gets its own view.

| Side | What they see | Why they pay |
| --- | --- | --- |
| Engineering | A check on every pull request: who it affects, what was promised, the exact fix. Nothing new to open. | Ship agent-written code without breaking customer commitments |
| Business (customer success, product, compliance) | A weekly report, e.g. "4 changes stopped that would have broken promises to 600 customers" | Customer trust, renewals, audit readiness |

**First market:** B2B software companies that sell to enterprises. They hold the most checkable promises (custom contract terms, SLAs, sales-call commitments, steady support tickets), use coding agents heavily and buy developer tools quickly.

**Second market:** regulated fintech and insurance, where compliance makes the same product more urgent and justifies a higher price.

It plugs into rituals teams already run instead of adding a process: one line in the definition of done ("no broken customer promises"), customer evidence attached to stories during refinement, and "promises protected" as a standing sprint-review slide. It should not be pitched as an agile tool, which would put it up against Jira and Atlassian.

## Why it matters

The cost of not having it is a steady drain of time, a recurring compliance bill, and occasional large losses when promises and code drift apart.

| Pain | Evidence | Who feels it |
| --- | --- | --- |
| Time lost finding context | Finding information is developers' top source of friction; 50% lose 10+ hours a week to organisational inefficiencies ([Atlassian, 2025](https://www.atlassian.com/blog/developer/developer-experience-report-2025)). A team of 50 developers spends 333 to 651 hours a week searching for answers ([CIO Dive on Stack Overflow](https://www.ciodive.com/news/knowledge-silos-software-retention-developers/630046/)). | Engineering |
| Compliance work | A first-year SOC 2 costs $25,000 to over $200,000, with internal time the largest hidden cost ([Drata](https://drata.com/learn/soc-2/cost)); 180 to 250 engineering hours during implementation alone ([Scrut](https://www.scrut.io/post/how-much-engineering-time-does-soc-2-compliance-cost)). | Compliance, engineering |
| Promises broken in code | Twitter paid a $150 million penalty after phone numbers collected for account security were used for ad targeting ([FTC](https://www.ftc.gov/news-events/news/press-releases/2022/05/ftc-charges-twitter-deceptively-using-account-security-data-sell-targeted-ads)). | Legal, leadership |
| Regulatory fines | European regulators issued about €1.2 billion in GDPR fines in 2025 and €7.1 billion since 2018 ([DLA Piper](https://www.dlapiper.com/en/insights/publications/2026/01/dla-piper-gdpr-fines-and-data-breach-survey-january-2026)). | Compliance, leadership |

Time savings are easy to agree with and hard to budget for. Fines and broken promises are rare per company but large, so the sharpest pain sits with regulated companies and those selling under enterprise contracts.

## Market size

The core market is roughly $1 billion to $4 billion a year today, and grows as agents write more of the code. It sits where three markets meet:

| Neighbouring market | Size | Source |
| --- | --- | --- |
| Compliance software (GRC) | $6.5 billion in 2025, $10.9 billion by 2031 (other analysts define it far more broadly) | [Verdantix](https://www.verdantix.com/insights/press-release/geopolitical-shocks-and-ai-risks-push-grc-software-market-towards--11-billion-as-legacy-risk-tools-struggle-to-keep-pace) |
| Voice-of-customer software | $9.18 billion in 2026, $19.83 billion by 2031 | [Mordor Intelligence](https://www.giiresearch.com/report/moi2117600-voice-customer-software-market-share-analysis.html) |
| AI code review | No clean market figure; CodeRabbit alone went from $10 million to $100 million ARR in just over a year | [Pulse 2.0](https://pulse2.com/coderabbit-100-million-arr-milestone-reached-as-ai-code-validation-demand-accelerates/) |

Buyers already pay for each half of the idea: Vanta crossed $300 million ARR in compliance automation ([Vanta](https://vanta.com/resources/vanta-crosses-300m-in-arr-as-growth-accelerates)), and Glean reached $200 million ARR in enterprise search ([Futurum](https://futurumgroup.com/insights/glean-doubles-arr-to-200m-can-its-knowledge-graph-beat-copilot/)).

Bottom-up estimates (the shares and prices are assumptions):

- **Per developer:** 36.5 million professional developers ([SlashData via ShiftMag](https://shiftmag.dev/there-are-47-million-developers-in-the-world-5200)). If 20 to 30% work where contracts or compliance matter, at $20 to $30 per developer per month, that is about $1.75 billion to $3.9 billion a year.
- **Per company:** over 33,200 SaaS companies ([SellersCommerce](https://www.sellerscommerce.com/blog/saas-statistics/)), plus banks and insurers that build software. If 5,000 to 10,000 are a fit at $50,000 to $250,000 a year, that is about $0.25 billion to $2.5 billion a year.

Size is not the constraint: $100 million ARR is about 1,000 customers at $100,000 a year, a few percent of the companies that fit.

## Competitive landscape

Others hold pieces of this, but nobody connects customer promises to code at the moment of change.

&#91;embedded content: competitive landscape · checking code vs knowing promises\]

Code reviewers check changes but only against tickets and specs; Vanta and BuildBetter hold promises but never check code. The top-right corner is open apart from privacy-only scanners.

- **Closest threat: Vanta Customer Commitments.** It tracks the security, compliance and privacy obligations in customer contracts, such as incident-notification SLAs and data-deletion timelines ([Vanta](https://help.vanta.com/en/articles/13931299-managing-customer-commitments)). Vanta never reads the contents of a company's code ([Vanta](https://help.vanta.com/hc/en-us/articles/14869324947348-What-field-on-a-user-s-GitHub-profile-does-Vanta-use-to-associate-a-GitHub-user-to-a-Vanta-user)), and refunds, pricing and sales commitments are out of its scope.
- **Closest in spirit: BuildBetter.** A customer-feedback platform moving into coding agents, it aims to help agents understand what was promised ([BuildBetter](https://buildbetter.ai/development)). Its review runs inside the agent rather than as a merge gate, and it works from calls and tickets, not contracts.
- **Checking against tickets is now standard.** For teams that connect Jira, Qodo surfaces at least one requirement gap on every fifth pull request ([Atlassian Marketplace](https://marketplace.atlassian.com/apps/1216983925)); CodeRabbit, Atlassian and Baz do similar checks. All of them trust the ticket.
- **Open source is fragmented.** [IronSpec](https://github.com/idansarfati/ironspec), Specky, rac-core and PR-Agent, now community-owned ([Qodo](https://www.qodo.ai/blog/qodo-is-handing-pr-agent-over-to-the-community/)), handle generic rules and specs. None models promises with a source, a scope and the accounts they cover.

The resulting position: Vanta knows what you promised; this product makes sure your code keeps it.

## Open-source strategy and business model

Open-source the promise format and the local checker; charge for the shared server where a company keeps its promises.

Open source suits this product for three reasons. It touches people's code, so being inspectable builds trust. Coding agents discover tools through MCP, so a free local server spreads without a sales team. And the big players here (Vanta, CodeRabbit, BuildBetter's customer data) are closed, while the open-source space is a set of small, fragmented projects, which is when a simple standard can win. AGENTS.md reached more than 60,000 open-source projects within months of its August 2025 release ([OpenAI](https://openai.com/index/agentic-ai-foundation/)).

**The open standard is the core.** A `PROMISES.md` file in the repo lists what the software commits to. Unlike generic rule files, every promise carries its source, its scope, structured values and a severity. An illustrative entry:

```markdown
## refund-window-annual
- promise: Annual plans can be refunded pro rata within 30 days
- value: refund_window_days = 30
- scope: plan = annual
- source: Terms of Service §4.2; Acme contract, clause 7.1
- severity: block
- owner: legal
```

**The paid line follows the buyer.** GitLab's rule for open core: features an individual contributor wants stay open source, features an executive wants go in the highest paid plan ([InformationWeek](https://www.informationweek.com/devops/qanda-gitlab-ceo-sid-sijbrandij-on-open-core-and-devops/a/d-id/1334547)). Here, anything that touches a business system or involves a second person is paid.

|  | Free (open source, local) | Team (hosted, paid) | Enterprise (our cloud or theirs) |
| --- | --- | --- | --- |
| Who it's for | One developer and their agent | A product team | Compliance, legal, leadership |
| Promises | Written by hand in `PROMISES.md` | Imported from contracts, support tools, sales calls, CRM | Plus regulations and internal policies |
| Checks | Local check, MCP server, GitHub Action | Blocking pull-request check with affected accounts | Approval routing to legal or product |
| Shared space | No | One promise catalogue for the team | Permissions per data source |
| Reporting | No | Weekly "promises protected" report | Audit trail for regulators |
| Deployment | The developer's machine | Our cloud | Self-hosted or private cloud |

Three principles keep the model honest:

- **Incumbents become sources, not rivals.** Importers for Vanta's commitments, BuildBetter and the CRM write into one open format, so the project becomes the neutral layer every tool feeds and every agent reads.
- **Charge for features, not hosting.** Large companies keep sensitive data in-house: GitLab's hosted service was used mostly by small teams while large organisations self-hosted, so it monetised single-tenant installs ([GTM map](https://guptadeepak.com/gtm-map/companies/gitlab/)).
- **Never move a free feature into a paid tier.** GitLab made that a public promise ([GitLab handbook](https://handbook.gitlab.com/handbook/company/stewardship/)); breaking it loses a developer community fast, and would look especially bad for a product about keeping promises.

Once adopted, the format can go to a neutral foundation, as AGENTS.md did, while the company keeps the best implementation and the paid server.

## Risks and open questions

The biggest risks are being absorbed as someone else's feature and getting the accuracy right, not whether it can be built.

| Risk | Why it matters | Mitigation |
| --- | --- | --- |
| Becoming a feature | Vanta, CodeRabbit, Qodo or BuildBetter could add promises as one more source; Vanta already holds contract commitments and a GitHub integration | Own the hard parts: promises mapped to code and accounts, kept current, with few false alarms; own the open standard |
| False alarms | One wrong block costs more trust than one missed gap | Promises stored as structured values, confirmed once by a person; block only on contracts and compliance |
| Promises hide outside code | Some live in config, feature flags or billing settings | Start with promises mapped to code; widen coverage as mappings grow |
| Sensitive data | Contracts and call recordings are among a company's most sensitive data | Local-first open source; self-hosted enterprise option; security credentials early |
| The standards race | Small spec projects for agents could become the default format first | Ship the format early, make it useful alone in five minutes |
| Users without revenue | Open-source adoption doesn't pay by itself | A clear upgrade moment: first business system connected, or a second person on the same promises |

Open questions:

- Who pays first: engineering leadership, or customer success and compliance?
- Which promise sources matter most at the start: terms, contracts, sales calls or support tickets?
- Where exactly is the line between blocking a merge and only advising?
- Will companies share contracts and customer data with a young company? That is the real test of the concept.

## Sources

- [CodeRabbit passes $100 million in ARR](https://coderabbit.ai/blog/coderabbit-100-million-arr) and [Pulse 2.0 on CodeRabbit's growth](https://pulse2.com/coderabbit-100-million-arr-milestone-reached-as-ai-code-validation-demand-accelerates/)
- [Atlassian State of Developer Experience 2025](https://www.atlassian.com/blog/developer/developer-experience-report-2025) and [2026](https://www.atlassian.com/teams/software-development/state-of-developer-experience-2026)
- [CIO Dive on Stack Overflow's knowledge-silo findings](https://www.ciodive.com/news/knowledge-silos-software-retention-developers/630046/)
- [Drata: SOC 2 cost](https://drata.com/learn/soc-2/cost) and [Scrut: SOC 2 engineering time](https://www.scrut.io/post/how-much-engineering-time-does-soc-2-compliance-cost)
- [FTC: Twitter penalty](https://www.ftc.gov/news-events/news/press-releases/2022/05/ftc-charges-twitter-deceptively-using-account-security-data-sell-targeted-ads)
- [DLA Piper GDPR Fines and Data Breach Survey, January 2026](https://www.dlapiper.com/en/insights/publications/2026/01/dla-piper-gdpr-fines-and-data-breach-survey-january-2026)
- [Verdantix GRC market forecast](https://www.verdantix.com/insights/press-release/geopolitical-shocks-and-ai-risks-push-grc-software-market-towards--11-billion-as-legacy-risk-tools-struggle-to-keep-pace) and [Mordor Intelligence voice-of-customer forecast](https://www.giiresearch.com/report/moi2117600-voice-customer-software-market-share-analysis.html)
- [Vanta crosses $300M ARR](https://vanta.com/resources/vanta-crosses-300m-in-arr-as-growth-accelerates) and [Futurum on Glean's ARR](https://futurumgroup.com/insights/glean-doubles-arr-to-200m-can-its-knowledge-graph-beat-copilot/)
- [SlashData developer population via ShiftMag](https://shiftmag.dev/there-are-47-million-developers-in-the-world-5200) and [SellersCommerce SaaS statistics](https://www.sellerscommerce.com/blog/saas-statistics/)
- [Vanta Customer Commitments](https://help.vanta.com/en/articles/13931299-managing-customer-commitments) and [Vanta GitHub data collected](https://help.vanta.com/hc/en-us/articles/14869324947348-What-field-on-a-user-s-GitHub-profile-does-Vanta-use-to-associate-a-GitHub-user-to-a-Vanta-user)
- [BuildBetter for engineering teams](https://buildbetter.ai/development)
- [Qodo on the Atlassian Marketplace](https://marketplace.atlassian.com/apps/1216983925) and [Qodo hands PR-Agent to the community](https://www.qodo.ai/blog/qodo-is-handing-pr-agent-over-to-the-community/)
- [IronSpec](https://github.com/idansarfati/ironspec)
- [OpenAI: AGENTS.md and the Agentic AI Foundation](https://openai.com/index/agentic-ai-foundation/)
- [InformationWeek interview with GitLab's CEO on open core](https://www.informationweek.com/devops/qanda-gitlab-ceo-sid-sijbrandij-on-open-core-and-devops/a/d-id/1334547), [GitLab stewardship](https://handbook.gitlab.com/handbook/company/stewardship/) and [GitLab go-to-market history](https://guptadeepak.com/gtm-map/companies/gitlab/)
