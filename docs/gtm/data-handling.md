# Data handling: one page for your security reviewer

This sheet covers the local pilot and the optional hosted API in the source tree. Divina holds no SOC 2 report (Type I or II) or other security certification. [Hosted implementation status](../hosted/design.md#status-vs-design)

## 1. What runs where (the pilot)

| Component | Runs on | Network use by Divina |
| --- | --- | --- |
| Local `divina` CLI (including anchor suggestions and checks) | The developer's machine or your CI runner | None |
| MCP in local mode (`divina-mcp`, five tools) | The developer's machine, started by their coding agent over stdio | None |
| Agent skill | Text instructions in the repo or agent config | None |
| GitHub Action | Your GitHub Actions runner | Calls the GitHub API with the workflow's `GITHUB_TOKEN` to read the PR diff and post one comment. No call to us. |
| Web catalogue (`apps/web`) | A laptop, started by hand; reads one local `PROMISES.md` | No Divina API traffic in local preview mode. |

The open-source checker makes no model calls. The pilot builds from source with Node.js 20+ and the pinned pnpm version.

Your coding agent can include the returned promises in the context it sends to its model provider under your existing agreement.

## 2. What Divina reads

- `PROMISES.md` (the promises you chose to write: statement, value, scope, source label, severity, owner, anchors).
- The diff of the change being checked (local `git diff`, or the PR diff from GitHub inside the runner), to match it against anchors: file paths, symbols, config keys, literal values.

Anchor application writes to the local promise file after review. The Action posts a comment with promise IDs, statements, match reasons and available paths or changed lines, sources and owners. Anyone who can read the PR can read that comment.

## 3. What leaves the machine

With the pilot's local store, the Action contacts GitHub and Divina makes no telemetry, analytics or crash-reporting calls. An optional remote store sends requests to the configured Divina API.

## 4. What a pilot never needs

- Contracts, signed or draft. The `source` field is a label (for example "Terms of Service §4.2"), not the document.
- Customer, account, or personal data of any kind.
- Source-code access for us, repository access for us, or any credential. Setup is done on a screenshare on your machine, or by you following the docs.
- Support tickets, call recordings, CRM access.

We draft promises from **public** pages (terms, refund policy, SLA, DPA) and from any clause **you** choose to paste. Pasting a non-public clause is optional; you may paraphrase it, and you may redact the counterparty. We ask that you not share a clause that a confidentiality term forbids you to share.

During the pilot we also see what you show us: PR comments you forward, screenshots, labels on flags. You decide what to forward. Our notes use an alias for your company unless you agree otherwise.

## 5. What the hosted code handles

A configured remote project receives its token, org and project identifiers, and API requests. Sync can upload the promise Markdown. Findings can include promise IDs, matched anchors, paths, PR references, commit SHAs and a business verdict. Approval requests can carry a business summary and PR link. Keep code and customer details out of free-text fields. The detector and its input diffs stay on the developer machine or CI runner. Shipped clients omit source excerpts.

The server accepts account data through CSV and returns counts or a link. It applies a floor to small counts and omits account identities from the API results. Tenant isolation uses tested Postgres row-level security with a restricted runtime role. API tokens are hashed and expire. Response logging omits request bodies. Markdown export is available with read access.

Document imports store text in Postgres. Application-level document encryption and per-source group visibility are open. With extraction enabled, document text goes to the configured model client. Candidate publication requires human confirmation. Real-model evaluation and provider/subprocessor decisions are open. The Compose bundle awaits image builds and stack verification. Server licensing is undecided. [Server reference](../../apps/server/README.md) · [Roadmap](../../PLAN.md)

## 6. What we can honestly offer a security reviewer today

- Read the code; it is small and open source.
- Run the local pilot without a Divina API connection. The Action uses GitHub.
- A pilot scoped to public documents and no account data.
- A written agreement stating this page's terms.

We will answer "do you have SOC 2?" with: no, not yet, and not before we have it.

## 7. Contact and changes

Questions or a deletion request for anything you gave us (notes, screenshots, pasted clauses): ask the founder who ran your pilot; we delete on request. This page changes only with a dated edit in git.
