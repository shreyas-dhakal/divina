# Data handling: one page for your security reviewer

Status: describes the open-source software on `main` today, and what is proposed for hosted phases. The hosted server is **not built**. Proposed items are marked so. Technical source: [`docs/hosted/design.md`](../hosted/design.md) section 7. We hold **no SOC 2 report** (Type I or II) and no other security certification, and we do not claim one.

## 1. What runs where (the pilot)

| Component | Runs on | Network use by Divina |
| --- | --- | --- |
| `divina` CLI (`init`, `validate`, `list`, `check`) | The developer's machine or your CI runner | None |
| MCP server (`divina-mcp`, five tools) | The developer's machine, started by their coding agent over stdio | None |
| Agent skill | Text instructions in the repo or agent config | None |
| GitHub Action | Your GitHub Actions runner | Calls the GitHub API with the workflow's `GITHUB_TOKEN` to read the PR diff and post one comment. No call to us. |
| Web catalogue (`apps/web`) | A laptop, started by hand; reads one local `PROMISES.md` | None. No login, no database, no editing. |

Divina contains no model and no model API keys. Packages are not on npm yet, so a pilot installs from source you can read in full (Node 20+, pnpm).

Caveat that is not Divina's: your coding agent already sends context to its own model provider under your existing agreement. Divina adds the promises it returns (text from your `PROMISES.md`) to that context. It does not change who the agent talks to.

## 2. What Divina reads

- `PROMISES.md` (the promises you chose to write: statement, value, scope, source label, severity, owner, anchors).
- The diff of the change being checked (local `git diff`, or the PR diff from GitHub inside the runner), to match it against anchors: file paths, symbols, config keys, literal values.

It keeps nothing outside your machine or runner and writes only: `PROMISES.md` edits you make, and the PR comment (which contains promise ids, statements, match reasons with the matched file path and line text, source and owner). Anyone who can read the PR can read that comment; use a private repo if the promise wording is sensitive.

## 3. What leaves the machine

- **Open-source checker, MCP, skill, Action, catalogue: nothing goes to Divina or to us.** No telemetry, no analytics, no crash reporting. (Verify: the source is on GitHub; the packages make no network calls of their own.)
- The Action's traffic goes only to GitHub, as above.

## 4. What a pilot never needs

- Contracts, signed or draft. The `source` field is a label (for example "Terms of Service §4.2"), not the document.
- Customer, account, or personal data of any kind.
- Source-code access for us, repository access for us, or any credential. Setup is done on a screenshare on your machine, or by you following the docs.
- Support tickets, call recordings, CRM access.

We draft promises from **public** pages (terms, refund policy, SLA, DPA) and from any clause **you** choose to paste. Pasting a non-public clause is optional; you may paraphrase it, and you may redact the counterparty. We ask that you not share a clause that a confidentiality term forbids you to share.

During the pilot we also see what you show us: PR comments you forward, screenshots, labels on flags. You decide what to forward. Our notes use an alias for your company unless you agree otherwise.

## 5. What would be shared in later hosted phases (proposed, not built)

If a hosted server is built and you opt in, the design (D2, section 7.1) is:

| Would leave your environment | Would not leave |
| --- | --- |
| A token, org and project identifier | Source code, diffs, changed lines |
| Requests for promises by id | File contents, symbol or literal values from your code |
| Findings: promise ids, anchor kind, matched anchor value and file path, PR reference, commit SHA (a setting can report promise ids only) | Anything you did not ask for; no telemetry in the open-source clients by default |
| A short agent-written summary of the conflict (truncated; free text, so it could contain code, which is why the skill tells agents to describe it in business terms) | |

The detector would still run on your machine or CI, not on our server. Customer account data would flow the other way (from your systems into the server) only if you connect an importer, and affected-account counts would be computed on the server so account names are not sent to agents (D5).

Other proposed properties, to be built and tested, not promises today: per-tenant isolation with row-level security and isolation tests in CI; API tokens stored as hashes with mandatory expiry; confidential documents encrypted at rest with access logged; request logs without bodies; self-hosted single-tenant deployment with your own (or no) model endpoint; a model provider listed as a subprocessor for importers only, always with a human confirming each proposed promise; export of `PROMISES.md` on any plan, so nothing locks you in. Server licensing is undecided.

## 6. What we can honestly offer a security reviewer today

- Read the code; it is small and open source.
- Run it with no network access beyond GitHub.
- A pilot scoped to public documents and no account data.
- A written agreement stating this page's terms.

We will answer "do you have SOC 2?" with: no, not yet, and not before we have it.

## 7. Contact and changes

Questions or a deletion request for anything you gave us (notes, screenshots, pasted clauses): ask the founder who ran your pilot; we delete on request. This page changes only with a dated edit in git.
