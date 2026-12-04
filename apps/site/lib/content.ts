// Copy that must stay true of what exists today. Sources: README.md,
// "divina concept.md", docs/. Change it together with them.

export const REPO_URL = "https://github.com/shreyas-dhakal/divina"
export const PILOT_URL =
  `${REPO_URL}/issues/new?title=` +
  encodeURIComponent("Pilot interest: ") +
  "&body=" +
  encodeURIComponent(
    "Tell us what your team ships and which promises (contracts, refund terms, SLAs, retention rules) matter most.\n\nPlease do not paste contracts or customer data."
  )

export const PROMISES_SNIPPET = `## refund-window-annual
- promise: Annual plans can be refunded pro rata within 30 days of purchase
- value: refund_window_days = 30
- scope: plan = annual
- source: Terms of Service §4.2; Acme contract, clause 7.1
- severity: block
- enforce: true
- owner: legal
- anchors:
  - files: src/billing/refunds/**
  - symbols: refundWindowDays
  - literals: 30 near refund|window in src/billing/**
  - ignore: **/*.test.ts, fixtures/**`

export const ANCHORS: { name: string; matches: string }[] = [
  { name: "files", matches: "Globs against changed file paths" },
  { name: "symbols", matches: "Function, class or variable names, as whole words in changed lines" },
  { name: "keys", matches: "Config or feature-flag keys, as whole words in changed lines" },
  { name: "literals", matches: "Values in code, optionally constrained with near and in" },
  { name: "ignore", matches: "Globs excluded from every anchor of this promise" },
]

// Illustrative, from the concept document. Not output of today's CLI.
export const FINDING_EXAMPLE = `PR #912: refund window 30 → 14 days (written by coding agent)

Affects 412 annual customers. 3 have contracts saying 30 days.

✗ BLOCK   Conflicts with Terms §4.2 and 3 enterprise contracts (30 days)
⚠ REVIEW  Sales call with Acme, 12 Nov: promised 30 days on annual plans
⚠ REVIEW  7 support tickets last month asked for longer refunds
✓ OK      Matches #billing decision, 28 Nov: 14 days for monthly plans

→ Agent fix:  apply 14 days to monthly plans only; keep 30 for annual;
              update test_refunds.py
→ Human call: changing annual terms needs legal sign-off`

// Captured by running the built CLI (packages/cli/dist/index.js) in a scratch
// git repo: `divina init`, append the promise above, commit a policy.ts with
// `export const refundWindowDays = 30;`, change 30 to 14, then `divina check`.
export const TERMINAL_TRANSCRIPT = `$ divina validate
PROMISES.md: 1 promise, valid.

$ sed -i 's/= 30/= 14/' src/billing/refunds/policy.ts
$ divina check
Touches 1 promise (1 enforced)

✗ BLOCK  refund-window-annual [enforced]: Annual plans can be refunded pro rata within 30 days of purchase
           source: Terms of Service §4.2; Acme contract, clause 7.1   owner: legal
           why: file "src/billing/refunds/**" in src/billing/refunds/policy.ts
           why: symbol "refundWindowDays" in src/billing/refunds/policy.ts: export const refundWindowDays = 14;
           why: symbol "refundWindowDays" in src/billing/refunds/policy.ts: export const refundWindowDays = 30;
           why: literal "30 near refund|window in src/billing/**" in src/billing/refunds/policy.ts: export const refundWindowDays = 30;

$ divina check --fail-on-enforced; echo $?
1`

export const QUICKSTART_SNIPPET = `git clone ${REPO_URL}.git && cd divina
pnpm install && pnpm build
alias divina='node '"$PWD"'/packages/cli/dist/index.js'

# then, in your own repository:
divina init       # creates PROMISES.md
divina validate   # PROMISES.md: 1 promise, valid.
divina check      # promises your uncommitted changes touch, and why`

export const WORKS_TODAY = [
  "PROMISES.md format, parser and validator",
  "Deterministic detector (files, symbols, keys, literals)",
  "divina CLI: init, validate, list, check",
  "MCP server with five tools, reading a local PROMISES.md",
  "Agent skill and setup for Claude Code, Codex, Cursor",
  "GitHub Action that comments on pull requests",
]
export const PLANNED = [
  "Hosted server for keeping promises outside the repo (in development)",
  "Importers: contracts, terms, tickets into promises (not built)",
  "npm releases of @getdivina/* (nothing is published yet)",
]

export const TIERS: { row: string; free: string; team: string; enterprise: string }[] = [
  { row: "Who it's for", free: "One developer and their agent", team: "A product team", enterprise: "Compliance, legal, leadership" },
  { row: "Promises", free: "Written by hand in PROMISES.md", team: "Imported from contracts, support tools, sales calls, CRM", enterprise: "Plus regulations and internal policies" },
  { row: "Checks", free: "Local check, MCP server, GitHub Action", team: "Blocking pull-request check with affected accounts", enterprise: "Approval routing to legal or product" },
  { row: "Shared space", free: "No", team: "One promise catalogue for the team", enterprise: "Permissions per data source" },
  { row: "Reporting", free: "No", team: "Weekly “promises protected” report", enterprise: "Audit trail for regulators" },
  { row: "Deployment", free: "The developer's machine", team: "Hosted", enterprise: "Self-hosted or private cloud" },
]

export const FAQ: { q: string; a: string }[] = [
  {
    q: "Does my code leave my machine?",
    a: "No. The detector runs on your machine or in your CI. It reads the diff locally and matches it against the anchors in PROMISES.md. The planned hosted server holds promises only; it is designed never to receive a diff or source code.",
  },
  {
    q: "Is there an AI model inside?",
    a: "Not in the open-source core. The detector is deterministic: globs, whole-word symbol and key matches, and literal values. Your coding agent does the judging. There are no API keys and no model cost. If importers are built for the paid server, a model may help read contracts there, always behind a human confirmation step.",
  },
  {
    q: "Will it block my merges?",
    a: "Only if you ask it to. Divina flags by default. Blocking is opt-in per promise (enforce: true) and is only valid on promises with severity block.",
  },
  {
    q: "Can I use it today?",
    a: "Yes, from source. The open-source checker works today. Nothing is published to npm yet, so you clone, build and run it. The hosted server is in development.",
  },
  {
    q: "Will a free feature ever become paid?",
    a: "That is the plan's rule: never move a free feature into a paid tier. The paid line follows the buyer: anything that touches a business system or involves a second person is paid.",
  },
  {
    q: "What does the paid tier cost?",
    a: "There is no pricing yet. The paid tiers are planned and not for sale.",
  },
]
