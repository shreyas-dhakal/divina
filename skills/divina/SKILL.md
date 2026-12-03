---
name: divina
description: Check code changes against promises the company made to customers and regulators (contracts, terms, SLAs, compliance, support and sales commitments). Use whenever you edit code in a repo that has Divina promises (a `PROMISES.md` file or the Divina MCP server), and whenever you touch billing, pricing, plans, refunds, retention, data deletion, SLA, uptime, rate limits, terms, privacy or entitlement code.
---

# Divina: check promises before and after you change code

Divina holds promises the company made (contracts, terms, compliance, sales calls, tickets). You judge; Divina only retrieves. It makes no model calls. Promises live in `PROMISES.md` (or the file named by `DIVINA_PROMISES`). Use the Divina MCP tools: `list_promises`, `explain_promise`, `promises_for_files`, `promises_for_diff`, `suggest_anchors`. With a hosted store there are also `get_impact`, `request_decision`, `decision_status` and `report_finding` (the last only when the human wants findings tracked).

## Procedure

1. **Before editing:** call `promises_for_files` with the paths you plan to change. Read every returned promise (`promise`, `value`, `scope`, `source`, `severity`, `owner`). Plan around them.
2. **After editing:** call `promises_for_diff` with your own unified diff (`git diff`). Include new and renamed files.
3. **Judge each touched promise.** Does the changed code still honour its value and scope? Use `explain_promise` if the match reason is unclear. Say "breaks", "keeps" or "unclear". Never claim a break without quoting the changed line and the promise source.
4. **Decide who acts:**
   - Code contradicts the promise and the task did not intend that: **fix the code** and re-run step 2.
   - The task, ticket or user instruction deliberately contradicts the promise itself (e.g. new pricing vs. an old contract): **do not edit the code to "fix" it and never edit the promise.** If the hosted tools exist (`get_impact`, `request_decision`, `decision_status`; only present with a hosted store):
     1. `get_impact` with the promise ID for scale. Quote counts exactly as returned (`"<5"` stays `"<5"`); with a link instead of counts, hand the link to the human.
     2. `request_decision` with business-level `summary` and `requestedOutcome` and the PR link. No code, diffs or customer data (refused).
     3. Tell the human the approval ID, the promise and the owner. **Then WAIT.** Do not merge or finish the conflicting change.
     4. Call `decision_status` only when the human asks you to continue. Approved: proceed as agreed (a human updates the promise). Rejected: keep the promise and change the code.
     Without those tools: name the `owner` (or say none is listed), state the conflict, ask the human and wait.
5. **Weight by severity:**
   - `block` (contracts, compliance): must end resolved (code fixed) or escalated to the human. Never finish silently with one open.
   - `review`: mention briefly, with source. Advice only.
   - `info`: stay silent unless it changes your approach. Do not cry wolf; a promise you cannot connect to a changed line is not a finding.

## Output format

Lead with people and promises, not code style. One line per promise, strongest first, each with source and confidence (high/medium/low):

```text
Change: refund window 30 → 14 days

✗ BLOCK   Conflicts with Terms §4.2 and 3 enterprise contracts (30 days)
          src: contracts/acme.pdf §4; confidence high; owner: legal
⚠ REVIEW  Sales call with Acme, 12 Nov: promised 30 days on annual plans
          src: call notes; confidence medium
✓ OK      Matches #billing decision, 28 Nov: 14 days for monthly plans

→ Agent fix:  apply 14 days to monthly plans only; keep 30 for annual; update tests
→ Human call: changing annual terms needs legal sign-off (owner: legal)
```

Rules: every line cites the promise `source`. Always include "Agent fix" (what you did or will do) and "Human call" (what only a person can decide), or write `none`. If nothing is touched, say "No Divina promises affected" in one line.

## Anchors: `suggest_anchors`

Anchors link a promise to code. A promise without anchors never matches a diff. When one has none, or `confirmed` is not `true`, and it plainly relates to your task:

1. Call `suggest_anchors` with the promise ID and the project root if needed.
2. Review the ranked candidates, their evidence lines, and any warnings or truncation. Check the cited code against the promise. Prefer `files` plus `symbols` or `keys`. Use a scoped literal such as `30 near refund|window in src/billing/**` for common values. Check that `ignore` covers relevant tests and fixtures.
3. Run `divina anchors apply <id> --root <project>` to regenerate the suggestions from the local `PROMISES.md` and preview the merge. Review the diff and use `--yes` only with authorization to apply it.
4. Ask the human to review the resulting anchors and set `confirmed: true`.

Literal grammar: `<text> [near a|b] [in <glob>]`. `near` needs one of the words on the same changed line (case-insensitive substring); `in` limits the files. Wrap multi-word text or text with commas in backticks: `` `grace period` ``. Anchors match whole words on added and removed lines, and `promises_for_files` uses only `files` anchors, so keep a `files` anchor on promises you want surfaced before editing. Format: `docs/promises-format.md`.

## Don'ts

- Don't poll `decision_status` on a timer, put code or customer names in `request_decision`, or invent impact numbers.
- Don't edit or delete promises to make a check pass. Use `divina anchors apply` for anchor proposals and leave confirmation to the human.
- Don't skip the before-edit call because the change looks small.
- Don't guess a promise's meaning; cite it or ask.
