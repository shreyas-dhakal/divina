# Pilot metrics

Log a small set of numbers per pilot, so that weeks 0 to 4 end in evidence rather than impressions. Pair with [pilot-plan.md](pilot-plan.md). Record raw counts; judge nothing yourself where the partner is the judge.

## What to log

| Metric | Definition | Who judges | When |
| --- | --- | --- | --- |
| Promises written | Count of promises in the partner's `PROMISES.md` that pass `divina validate`. Also split: drafted by us vs by the partner; by source (terms / contract / sales call / tickets / regulation / other). | Counted | Weekly |
| Time to first flag | Minutes from "kickoff call starts" to the first `divina check` or Action comment that lists a promise. Also note active setup time. | Measured | Once |
| Flags | Number of times a touched promise was reported (CLI, MCP or Action), counted per promise per PR. | Counted | Weekly |
| Flag verdict | Each flag labelled by the partner: **useful** (real overlap with a promise, worth a look), **noise** (the change had nothing to do with it), or **unsure**. | **The partner** | Per flag |
| False alarm rate | noise ÷ (useful + noise + unsure), reported with the counts, never alone. | Derived | Weekly |
| Outcome | For each useful flag: **agent-fix** (the agent changed code to keep the promise), **human-call** (the promise or decision was escalated to a named owner), **no-action** (looked at it, nothing needed), or **missed** (broke a promise and no flag was raised; add as a row when the partner tells us). | Partner, with us | Per flag |
| Enforce choices | Promises set to `severity: block` + `enforce: true`, who decided, and why (Q3). | Recorded | Week 3 |
| Who opened what | Role (not name) of each person who opened the catalogue or a PR comment, and which promise they looked at (Q1). | Observed | Week 3 on |
| Data-sharing | What the partner chose to share: public docs only / pasted clause / contract / account list / refused, and the stated reason (Q4). | Recorded | Weeks 0 to 4 |
| Would keep using | Still running the Action at week 4 without a nudge; and a yes/no to "would you be upset if we stopped?" | Partner | Week 4 |

"Missed" rows are the most valuable: a promise broken without a flag shows where anchors fail, and no automated count will surface them.

## How to log

Keep two files per pilot, in a private location (not this repo): the flag log and the pilot summary. Use an alias for the company. Do not record customer names, account data, or code. Copy the flag's PR comment text only if the partner agrees.

### Flag log (one row per flag)

```csv
pilot,week,date,pr_ref,promise_id,source_type,surface,verdict,outcome,fix_minutes,notes
alias-a,2,2026-01-12,#123,refund-window-annual,terms,action,useful,agent-fix,15,"agent kept 30 days for annual"
alias-a,2,2026-01-13,#127,rate-limit-api,contract,cli,noise,no-action,,"matched literal 100 in an unrelated test"
```

Columns: `surface` is `cli`, `mcp` or `action`; `verdict` is `useful`, `noise` or `unsure`; `outcome` is `agent-fix`, `human-call`, `no-action` or `missed`; `fix_minutes` is the partner's estimate of time to resolve, blank if none. The rows above are format examples, not data.

### Pilot summary (one row per pilot, updated weekly)

| Pilot | Week | Promises (ours / theirs) | Time to first flag | Flags | Useful / noise / unsure | agent-fix / human-call / no-action / missed | Enforced | Opened catalogue (roles) | Shared | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| alias-a | 1 | | | | | | | | | |

## Rolling up across pilots

After each pilot, write answers to Q1 to Q4 in one sentence each, with the counts that support them, next to the week 0 answers. After three pilots, apply the kill criteria in the plan.

## Tie to packages/evals (planned)

`packages/evals` is **planned**, being built separately; it does not exist on `main` yet and this kit does not depend on it. When it exists, the idea is to turn the partner's "missed" and "noise" rows into fixture cases (an anonymised diff and promise, with the expected verdict) so that precision and recall are measured on real examples rather than ours alone. Until then, keep the flag log in a form that could be converted: promise id, source type, anchor that matched (from the "why" lines), verdict. Do not copy a partner's code into fixtures without their written permission.
