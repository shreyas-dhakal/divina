# Discovery interview (30 minutes)

Purpose: learn how this company really tracks promises to customers, whether code has broken one, who owns it, who would pay, and how they feel about sharing data. Not a sales call. Do not demo, do not describe Divina until the last 3 minutes, and only if asked.

Pair with [pilot-plan.md](pilot-plan.md) (the four questions) and [metrics.md](metrics.md) (where answers are recorded).

## Before the call

- Two people if possible: one asks, one writes. Ask permission to take notes; record audio only with explicit consent.
- Read their public terms, refund policy and SLA page. Note 3 promises you could ask about. Do not quote them back as a test.
- Open [the note template](#recording-findings).

## Ground rules

- Ask about the past ("tell me about the last time"), not hypotheticals ("would you use"). Past behaviour is evidence; opinions about a tool are not.
- Ask one question at a time, then wait. Silence is fine.
- Do not suggest answers. If you must clarify, offer a neutral frame ("for example, a retention period, a refund window, an uptime promise"), never the one you hope for.
- Follow "Why?" and "Can you walk me through it?" more than the script.

## Script

### Opening (2 min)

"Thanks for your time. I'm researching how software companies keep track of what they've promised customers, and what happens when the product changes. I'm not selling anything today. I'll ask about your experience; there are no right answers. Is it OK if I take notes?"

### A. How promises are tracked today (8 min)

1. When you commit to something for a customer, such as a contract term, an SLA, or a thing said on a call, where does that commitment end up written down?
2. Where else do promises live? (Prompt only if silent: contracts, the CRM, support tickets, Slack, people's heads. Ask: "Which of those would you trust least?")
3. Before a product change ships, how does anyone find out which promises it touches? Walk me through the last example.
4. How do coding agents or AI-assisted changes fit into that today, if at all?

*Listen for:* a named system vs "ask Sam"; whether a check exists before merge or only after; whether anyone has the whole list; whether agents are a recent change to the process.

### B. A real incident (8 min)

5. Tell me about a time a code or product change broke, or nearly broke, something promised to a customer or regulator.
6. How was it found, and how long after the change? Who found it?
7. What did it cost, in time, money, credits, or trust? (Estimates are fine; note them as estimates.)
8. What was changed afterwards, if anything?
9. If you can't think of one: how would you know if it had happened?

*Listen for:* a specific story with dates and people (strong) vs a general worry (weak); the source of the promise (contract, public terms, a call); how it was detected; whether the fix was code or a human decision.

### C. Ownership and payment (7 min)

10. Who owns the list of commitments made to customers? Who updates it?
11. Who would be affected, or blamed, if one were broken? 
12. When the company has bought tools for engineering quality or compliance, who decided and whose budget paid? Tell me about the most recent one.
13. Who would need to be involved before something that reads your repo is allowed to run?

*Listen for:* a named role and budget line; engineering vs customer success vs legal/compliance; procurement steps and timelines. Do not ask "would you pay for this?" or quote a price.

### D. Data-sharing comfort (4 min)

14. When a vendor needs access to something sensitive, how does that decision get made here? Who reviews it?
15. For contracts, customer lists, or support tickets, which could you share outside the company, and which never?
16. What would a vendor need to show you before you'd share a contract? (Prompt only if silent: a security report, self-hosting, a signed agreement.)
17. What have you said no to before, and why?

*Listen for:* the real reason for refusals (policy, customer clauses, trust in a young company); whether public documents are fine; whether self-hosting changes the answer. Do not claim certifications; say what exists today: the pilot runs the checker locally and, if enabled, the Action posts to GitHub ([data handling](data-handling.md)).

### Close (1 min)

"If I wanted to try something small with your team over four weeks, what would make that a bad idea?" Then, only if there is interest: describe the pilot in two sentences and send [the overview](outreach.md#one-page-overview) afterwards. Ask who else to talk to.

## Recording findings

Write within an hour of the call, separating **what they said** from **what you think**. Use direct quotes in quotation marks; mark paraphrase as paraphrase. Never record names of their customers; refer to "a large customer".

```markdown
# Interview: <company alias> · <date> · <interviewer>

Role of interviewee: <title>   Company size: <engineers / total>   Uses coding agents: <yes/no/which>

## A. Tracking today
- Where promises live:
- Check before merge? <yes/no, how>
- Quotes:

## B. Incident
- Story (one paragraph, facts only):
- Detected by / after how long:
- Cost (stated, estimate/measured):
- Source of the promise: <terms | contract | sales call | tickets | regulation | other>

## C. Ownership and payment
- Owner of the list:
- Likely payer (role, budget line):
- Approval steps for a new tool:

## D. Data sharing
- OK to share: <public docs | clauses | contracts | accounts | none>
- Conditions stated:
- Refusals and reasons:

## Verdict (fill last)
- Fits the pilot profile? <yes/no/why>
- Evidence for / against Q1 (who pays), Q2 (source), Q3 (block vs advise), Q4 (sharing):
- Follow-up:
```

After 5 interviews, tally the verdicts against the hypotheses in [pilot-plan.md](pilot-plan.md#3-what-we-want-to-learn). A story with a date and a cost counts; "it would be nice" does not.
