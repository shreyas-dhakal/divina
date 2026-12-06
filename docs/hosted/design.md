# Hosted Divina: server and web app design

Status: design proposal, nothing here is implemented. Written against `main` at `bf3554a`.

The open-source part is done: format, detector, local store, MCP server, CLI, Action. This document designs the paid part: a server where a company keeps its promises, ties code to them, and brings in a second person (legal, product, sales, customer success).

Everything marked **Proposed** is new. Everything described as **Today** was checked against the code on `main`.

Supporting files: [`schema.sql`](./schema.sql) (Postgres schema, loaded and row-level security smoke-tested on a local PostgreSQL).

## Contents

- [0. Decisions at a glance](#0-decisions-at-a-glance)
- [1. RemoteStore and the HTTP API](#1-remotestore-and-the-http-api)
- [2. Data model](#2-data-model)
- [3. Two-way sync with the repo](#3-two-way-sync-with-the-repo)
- [4. Sources and importers](#4-sources-and-importers)
- [5. Approval routing](#5-approval-routing)
- [6. Account impact](#6-account-impact)
- [7. Security and deployment](#7-security-and-deployment)
- [8. Free vs paid](#8-free-vs-paid)
- [9. Frontend](#9-frontend)
- [10. Build plan](#10-build-plan)
- [11. Open questions and risks](#11-open-questions-and-risks)

## 0. Decisions at a glance

| # | Decision | Why |
| --- | --- | --- |
| D1 | `PromiseStore` (`list`, `get`) stays frozen. `RemoteStore` implements it. Everything hosted-only (impact, approvals, findings) sits in a separate `HostedClient` that is not part of `PromiseStore`. | Free code paths never depend on the server. Switching is config, not a migration. |
| D2 | The detector keeps running on the developer's machine or CI runner. The server never sees a diff or source code. | Trust, and it keeps "no LLM, deterministic" true for the check itself. |
| D3 | Field ownership split: the server owns the business fields (`promise`, `value`, `scope`, `source`, `severity`, `enforce`, `owner`). The repo owns `anchors`. | Business people edit the first group, engineers the second. This removes most sync conflicts by construction. |
| D4 | Importers propose, humans confirm. A proposal is never served to the detector. Models may be used only in importers on the paid server. | Keeps the open-source core model-free and false alarms rare. |
| D5 | Account impact is computed on the server. The client sends promise ids and gets back counts, never account names. | "Affects 412 customers" without moving customer data to the agent or a third party. |
| D6 | A shared Postgres with row-level security for the cloud; the same images, single-tenant, for self-hosted. | One codebase, two deployments, isolation that is testable. |
| D7 | `PROMISES.md` export is available on every plan, including lapsed ones. | No lock-in. The format is the product's trust anchor. |
| D8 | v1 importers, in order: (1) policy and contract documents, (2) account directory (CSV, then one CRM or billing connector), (3) support tickets. | See [section 4](#4-sources-and-importers). |

## 1. RemoteStore and the HTTP API

### 1.1 What exists today

- `PromiseStore` in `packages/core/src/index.ts`: `list(): Promise<PromiseRecord[]>` and `get(id)`. `LocalStore` implements it, reading `PROMISES.md` on every call.
- Selection today is by path only: `DIVINA_PROMISES` (env, read in `packages/mcp/src/bin.ts`), `--file` (CLI), `promises-path` (Action input). Each caller builds `createLocalStore(path)` itself.
- MCP tools today: `list_promises`, `explain_promise`, `promises_for_files`, `promises_for_diff`, `suggest_anchors`.

### 1.2 Shape

```
                                         ┌────────────── developer machine / CI runner ──────────────┐
coding agent ──MCP──> divina-mcp ──┐     │                                                           │
CLI (divina check) ────────────────┼──> createStore(config) ──┬─ LocalStore  ── PROMISES.md           │
Action (divina/action) ────────────┘     │  (packages/remote-store)  └─ RemoteStore ──HTTPS──┐        │
                                         │        │                                          │        │
                                         │   detector (local, no LLM, sees the diff)         │        │
                                         └───────────────────────────────────────────────────┼────────┘
                                                                                             ▼
                                                            apps/server  (promises, impact, approvals, audit)
                                                                  │            └─ Postgres, object store
                                                                  └─ importers (may call a model, see §4)
```

Package `packages/remote-store` (**Proposed**, open source, same licence as the rest of the repo) contains:

| Export | Purpose |
| --- | --- |
| `RemoteStore implements PromiseStore` | `list()` follows pagination, `get(id)` is one request. Both use the ETag cache. |
| `HostedClient` | Hosted-only calls: `reportFinding`, `getImpact`, `requestDecision`, `getDecision`, `syncPush`. Used by the Action, CLI and the extra MCP tools. |
| `resolveConfig(env, cwd, flags)` | Turns flags, env and `divina.json` into one config object. |
| `createStore(config): PromiseStore` | Returns `LocalStore` or `RemoteStore`. This is the only function callers change to. |

The client is open source on purpose: anyone can read exactly what leaves their machine, and self-hosters need it. The server is what is paid for.

### 1.3 Selecting local vs remote (exact proposed keys)

Config file `divina.json` at the repo root (committed; contains no secrets):

```json
{
  "store": "remote",
  "local": { "path": "PROMISES.md" },
  "remote": {
    "url": "https://divina.example.com",
    "org": "acme",
    "project": "web-app",
    "tokenEnv": "DIVINA_TOKEN",
    "onUnavailable": "snapshot"
  }
}
```

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `store` | `"local"` \| `"remote"` | `"local"` | Which backend. Absent file means local. |
| `local.path` | string | `PROMISES.md` | Same as today's `DIVINA_PROMISES`, `--file`, `promises-path`. |
| `remote.url` | https URL | none, required for remote | Server base URL. Self-hosted points here. |
| `remote.org` | slug | none, required | Organisation slug. |
| `remote.project` | slug | none, required | Project (repo) slug within the org. |
| `remote.tokenEnv` | env var name | `DIVINA_TOKEN` | Name of the env var holding the token. The token itself is never in the file. |
| `remote.onUnavailable` | `"snapshot"` \| `"fail"` | `"snapshot"` | If the server cannot be reached: use the last exported `local.path` file plus the on-disk cache (and warn), or fail. A check that cannot load promises never reports "clean"; with no snapshot it exits with an error. |
| `remote.cacheDir` | path | `~/.cache/divina` | ETag cache location. |

Environment variables (override the file; flags override env):

| Variable | Overrides | Note |
| --- | --- | --- |
| `DIVINA_STORE` | `store` | `local` or `remote` |
| `DIVINA_URL` | `remote.url` | |
| `DIVINA_ORG`, `DIVINA_PROJECT` | `remote.org`, `remote.project` | |
| `DIVINA_TOKEN` | the token | The only way to supply the secret. |
| `DIVINA_PROMISES` | `local.path` | **Exists today**; keeps working unchanged. |

Precedence: flag > env > `divina.json` > default. Setting `DIVINA_TOKEN` alone never switches the store; `store` must say `remote`. That prevents a stray token from silently changing what a check reads.

Per caller:

| Caller | Today | Proposed |
| --- | --- | --- |
| `divina-mcp` (`npx -y @getdivina/mcp`) | `createLocalStore(env.DIVINA_PROMISES)` | `createStore(resolveConfig(...))`. With `store: remote` it also registers `get_impact` and `request_decision` (see 1.5). With `store: local` it registers exactly today's five tools. |
| CLI (`npx @getdivina/cli`) | `--file path` | Same `--file` for local. New global flags `--store`, `--remote-url`, `--org`, `--project`. New hosted-only commands: `divina sync pull|push`, `divina login` (stores nothing; prints how to set `DIVINA_TOKEN`). |
| Action | input `promises-path` | New inputs `store`, `server-url`, `org`, `project`, `token` (from a secret). With `store: remote` the Action also reports the finding to the server and adds impact and approval status to its comment. |

A hosted-only tool or command run against a local store fails with a plain message ("needs a Divina server; see divina.json"), it never degrades silently.

### 1.4 HTTP API v1

Base path `/v1`. JSON. All requests carry `Authorization: Bearer <token>`.

**Resources**

| Method and path | Scope | Purpose |
| --- | --- | --- |
| `GET /v1/orgs/{org}/projects/{project}/promises` | `promises:read` | List active promises with this project's anchors. Query: `limit` (default 100, max 500), `cursor`, `owner`, `severity`, `updated_since`. Used by `RemoteStore.list()`. |
| `GET /v1/orgs/{org}/projects/{project}/promises/{id}` | `promises:read` | One promise. Used by `RemoteStore.get(id)`. 404 if the id is not active in this org. |
| `GET /v1/orgs/{org}/projects/{project}/export` | `promises:read` | The same set as one `PROMISES.md` (`Accept: text/markdown`) or JSON. Available on every plan. |
| `PUT /v1/orgs/{org}/projects/{project}/anchors` | `sync:write` | CI pushes anchors read from the repo. Body: `{ repoSha, anchors: { "<id>": { …Anchors } } }`. Idempotent per `repoSha`. See section 3. |
| `POST /v1/orgs/{org}/projects/{project}/sync/import` | `sync:write` | First connect: upload an existing `PROMISES.md` as `origin: repo` promises (an admin confirms in the UI). |
| `POST /v1/orgs/{org}/projects/{project}/findings` | `findings:write` | Report touched promises for a PR or session. Returns the enriched finding (impact, approval state). |
| `GET /v1/orgs/{org}/projects/{project}/findings/{id}` | `findings:read` | A finding, as the PR view shows it. |
| `POST /v1/orgs/{org}/impact` | `impact:read` | Counts for a set of promise ids, optionally with a hypothetical value. Returns counts only (section 6). |
| `POST /v1/orgs/{org}/approvals` | `approvals:request` | Agent or CI asks a human to decide. Returns `202` with the approval id. |
| `GET /v1/orgs/{org}/approvals/{id}` | `approvals:request` | Status, and the decision when there is one. Polled by the agent or Action. |
| `GET /v1/orgs/{org}/approvals` | session only | The inbox (web app). Filters: `status`, `group`. |
| `POST /v1/orgs/{org}/approvals/{id}/decisions` | session only | A human approves or rejects. Humans only; no token scope can call this. |
| `GET /v1/orgs/{org}/audit` | session, `admin` | Audit events; `format=csv` or `ndjson`, with the chain hashes. |
| `GET /v1/orgs/{org}/tokens`, `POST …/tokens`, `DELETE …/tokens/{id}` | session, `admin` | Token management. The secret is returned once on creation. |
| Sources, imports, accounts, reports | session | Web app endpoints under `/v1/orgs/{org}/sources`, `/imports`, `/accounts`, `/reports/weekly`. Not used by the open-source clients. |
| `POST /v1/auth/github-oidc` | none (OIDC) | Exchange a GitHub Actions OIDC token for a short-lived CI token (**Proposed**, M3). |

**Promise representation** (`GET …/promises/{id}`). It is `PromiseRecord` exactly, plus fields that clients may ignore:

```json
{
  "id": "refund-window-annual",
  "promise": "Annual plans can be refunded pro rata within 30 days of purchase",
  "value": { "refund_window_days": 30 },
  "scope": { "plan": "annual" },
  "source": "Terms of Service §4.2; Acme contract, clause 7.1",
  "severity": "block",
  "enforce": true,
  "owner": "legal",
  "anchors": { "files": ["src/billing/refunds/**"], "literals": ["30 near refund|window in src/billing/**"], "confirmed": true },
  "meta": { "rev": 7, "updatedAt": "2026-11-20T09:14:00Z", "origin": "web", "sources": [{ "documentId": "…", "locator": "§4.2" }] }
}
```

`RemoteStore` strips `meta` before returning a `PromiseRecord` to callers, so nothing downstream changes. Extra data (rev, provenance) is exposed through a separate `RemoteStore.meta(id)` for the hosted-only tools. No change to `packages/spec` is needed. The server's `source` string is rendered from the linked source documents, so every finding still cites a human-readable source.

Only promises with `status = active` are served. Import candidates, proposed edits and retired promises are never served to the detector.

**Pagination.** Cursor based: response `{ "items": [...], "nextCursor": "…" | null }`. Cursors are opaque and stable under inserts (ordered by promise id). `RemoteStore.list()` follows cursors to the end and returns the full array, which matches the interface.

**Caching.** Every collection and item response has a strong `ETag`. For the list, the ETag is a hash of the ordered `(promise id, promise rev, anchors rev)` set for the project, so any change, in any page, changes it. Clients send `If-None-Match` and get `304`. The server also sends `Cache-Control: private, max-age=0, must-revalidate`; clients always revalidate (cheap) rather than trusting staleness. The on-disk cache serves as the `snapshot` fallback when the server is unreachable.

**Versioning.** Major version in the path (`/v1`). Within a major version changes are additive only (new optional fields, new endpoints); clients ignore unknown fields. The PROMISES.md format version is separate and reported in `X-Divina-Format: 0` so the client can refuse a server that serves a newer incompatible format. `X-Divina-Server-Version` is informational. A breaking change means `/v2`, with `/v1` kept for a published deprecation period (length to be set, not promised here).

**Errors and limits.** `application/problem+json` (RFC 9457) with a stable `code`. `429` with `Retry-After`; rate limits per token. Mutating POSTs accept `Idempotency-Key`. Request bodies are size-capped (findings carry no code, so they are small by construction).

### 1.5 MCP exposure

| Surface | What it does | Phase |
| --- | --- | --- |
| Local `divina-mcp` with `store: remote` | The agent's normal route. Reads promises from the server through `RemoteStore`; detector runs locally. Same five tools as today, unchanged names and schemas. | M1 |
| Extra tools on the same local server, registered only for a remote store | `get_impact(ids)` (counts, section 6) and `request_decision(promiseId, summary, proposedChange?)` plus `decision_status(id)` (section 5). | M3 and M5 |
| Hosted streamable-HTTP MCP endpoint `POST /mcp` | For agents that cannot run a local process (web agents). Read-only: `list_promises`, `explain_promise`, and the extra tools. It does not offer `promises_for_files` or `promises_for_diff`, because those need paths or diffs that we choose not to receive. | Optional, after M5 |

The skill (`skills/divina/SKILL.md`) gets one additive paragraph when `request_decision` exists: escalate through it instead of only telling the human in chat. Without the tool, behaviour is unchanged.

### 1.6 Auth in one table

See [section 7.5](#75-token-scopes) for scopes. Humans use SSO or magic-link sessions in the web app. Machines use bearer tokens (`dvn_…`) minted in the web app. Tokens are org-scoped, optionally restricted to projects, and always expire.

## 2. Data model

Full DDL: [`schema.sql`](./schema.sql). Summary:

| Entity | Table(s) | Tenant-scoped | Notes |
| --- | --- | --- | --- |
| Org | `orgs` | root | RLS on `id`. Holds plan and deployment (`cloud` or `self_hosted`). |
| Users and roles | `users` (global), `memberships`, `groups`, `group_members`, `owner_routes` | `users` no; rest yes | Roles: `admin`, `editor`, `approver`, `viewer`. `owner_routes` maps the free-text `owner` field (`legal`) to a group. |
| Project (repo) | `projects` | yes | One row per repo. `unique(org_id, slug)`. |
| Promise | `promises`, `promise_revisions` | yes | `promises.slug` is `PromiseRecord.id`, unique per org. Every edit is a new immutable revision. A DB check mirrors the validator: `enforce` requires `severity = block`. |
| Provenance | `promise_sources` (+ `origin`, `created_by` on the revision) | yes | Links a revision to a source document, locator (`§4.2`) and the exact quoted span. |
| Anchors | `promise_anchors` | yes | Per promise, per project, append-only, with `confirmed`, `confirmed_by` and the `repo_sha` they came from. |
| Source and import | `source_connections`, `source_documents`, `imports`, `import_candidates` | yes | Candidates hold what an importer proposes; they are not promises until confirmed. |
| Account | `accounts` | yes | `external_ref` (id in the customer's CRM), optional `display_name`, `attributes` (`{"plan":"annual"}`). |
| Promise-to-account scope | `promise_account_scope` | yes | Explicit, account-specific rows only: `contract_term`, `commitment`, `exclusion`, each with value and source. The general population is computed (section 6). |
| Finding | `findings`, `finding_matches` | yes | Matches store anchor kind, value and path, never changed lines. |
| Approval | `approvals`, `approval_decisions`, `notification_channels`, `notifications` | yes | |
| Audit | `audit_events` | yes | Append-only (trigger blocks update and delete), hash-chained per org. |
| Tokens | `api_tokens` | yes | Hash only; scopes; optional project restriction; expiry required. |

Design choices worth stating:

- **Promises are org-level; anchors are project-level.** One refund promise can be anchored in the billing repo and the web repo. A project's PROMISES.md contains the promises that have anchors in that project.
- **Revisions are immutable.** A finding records the revision it matched, so the PR view and the audit trail stay true after a promise changes.
- **Tenant scope.** Every table with an `org_id` column has row-level security (`org_id = current_setting('app.org_id')`). The only global tables are `users` and migrations bookkeeping. `schema.sql` creates the policies in one loop over every table with an `org_id` column, so a new table that has the column is covered by default. Verified on a local PostgreSQL: with no org set a query returns zero rows; with one org set only its rows are visible; inserting a row for another org is rejected by the policy.
- **Not stored at all:** source code, diffs, changed lines, and (in opaque mode) customer names.

## 3. Two-way sync with the repo

`PROMISES.md` remains the portable format. The server is a richer home for the same records, and the file is always derivable from it.

### 3.1 Who owns what (the conflict rule)

| Fields | Owner | Edited where | Wins on conflict |
| --- | --- | --- | --- |
| `promise`, `value`, `scope`, `source`, `severity`, `enforce`, `owner` | Server | Web app, importers, approvals | **Server** |
| `anchors` (`files`, `symbols`, `keys`, `literals`, `ignore`, `confirmed`) | Repo | PROMISES.md in a PR | **Repo** |
| Promise existence | Server | Created by import, web, or first connect | Retired on the server: removed from the export |

Because the field sets are disjoint, a normal edit never conflicts. The two real conflict cases:

1. **Someone edits a server-owned field in the repo file.** (A developer changes `severity: block` to `review`.) The server wins: the next export PR reverts it. To avoid losing the intent, `divina sync push` (or the sync Action) detects the edit against the base revision recorded in the file, and opens an `approvals` entry of kind `repo_edit` addressed to the promise owner: "this PR proposes severity block to review". If the owner approves, it becomes a normal server revision (`origin: web`, `approval_id` set) and the export reflects it. Nothing is silently dropped, and a developer cannot weaken a block promise by editing a file.
2. **Anchors changed on the server.** The server does not accept anchor edits from the web app in v1. Anchors in the UI are read-only with a "propose anchors" action that opens a PR through the same export flow (v1.1). One writer per field.

### 3.2 Export: server to PROMISES.md

`GET …/export` and `divina sync pull` render the project's promises in the PROMISES.md format of `docs/promises-format.md`. The parser rejects unknown fields, so sync metadata goes in an HTML comment, which the format ignores:

```markdown
## refund-window-annual
<!-- divina:sync rev=7 base=9f3c1a -->
- promise: Annual plans can be refunded pro rata within 30 days of purchase
- severity: block
...
```

`base` is a short hash of the server-owned fields at that revision. It is the three-way-merge base for case 1. A file without markers (hand-written, or from the free tier) is still valid; markers are optional.

Delivery, without a GitHub App in v1: the sync Action (`mode: export`) runs on a schedule and on `repository_dispatch` (the server can fire it by webhook once the org adds a dispatch token). It compares `GET …/export` with the file on the default branch and, if different, pushes a `divina/sync` branch and opens or updates one PR, using the workflow's `github-token`. Merging that PR is how the repo copy updates: an auditable, reviewable path. A GitHub App that opens PRs and sets commit statuses directly is a later convenience, not a v1 dependency.

### 3.3 Import: PROMISES.md to server

| Event | Flow |
| --- | --- |
| First connect (repo already has PROMISES.md, e.g. a free-tier user upgrading) | `divina sync init` posts the file to `…/sync/import`. Promises become `origin: repo` candidates; an admin confirms them once in the UI (it is the "upgrade moment"). Parse errors are reported with the same `file:line` messages as `divina validate`. |
| Anchors change in a merged PR | The Action on the default branch runs `divina sync push`: it parses PROMISES.md and calls `PUT …/anchors` with `repoSha`. The server stores a new `promise_anchors` revision per changed promise. Unknown ids are rejected with a list (a promise cannot be created by editing a file after first connect; that goes through import or the web app). |
| New hand-written promise after first connect | Appears as an `import_review` approval for the owner: it is a second person's commitment, so a second person confirms it. |

### 3.4 How confirmed anchors flow back

1. The agent calls `suggest_anchors` (free, local), proposes an `Anchors` object.
2. A human edits PROMISES.md in a PR and sets `confirmed: true`. The PR review is the confirmation.
3. On merge, `divina sync push` sends the anchors. The server records `confirmed`, `confirmed_by` (the merge commit's author) and `repo_sha`, and writes an audit event `anchors.confirmed`.
4. The web catalogue shows the promise as "anchored, confirmed by X, at commit Y". Promises with no confirmed anchors show as "not enforced by code", the honest gap list for the weekly report.

The server cannot verify `confirmed: true` was reviewed, only that it arrived from a token scoped to this project from the default branch. That limit is stated in the UI ("confirmed in the repo at <sha>") rather than overclaimed.

```mermaid
sequenceDiagram
    participant W as Web app (owner)
    participant S as Server
    participant A as Sync Action
    participant R as Repo (PROMISES.md)
    W->>S: edit severity / value (new revision)
    S-->>A: repository_dispatch (optional)
    A->>S: GET export
    A->>R: open PR "divina/sync"
    Note over R: human merges
    R->>A: merged to default branch
    A->>S: PUT anchors (repoSha) via sync push
    S->>S: new anchors revision + audit event
```

## 4. Sources and importers

### 4.1 Priority order for v1 (three)

| # | Importer | Why it is here | Why not later or earlier |
| --- | --- | --- | --- |
| 1 | **Policy and contract documents**: public pages first (terms of service, privacy policy, SLA page, DPA), then uploaded files (PDF, DOCX, Markdown), then pasted clauses. | Terms and contracts are where `block` promises live; the concept says they are the only sources that may block. Public documents carry no sensitivity, so a young company can start here without anyone sharing a contract. Same pipeline serves contracts when trust exists. | Highest value per unit of trust asked. Everything else is advisory. |
| 2 | **Account directory**: CSV upload first (zero integration), then one connector to the CRM or billing system a design partner uses. Optionally with per-account contract terms (a column `refund_window_days = 30` or a clause link). | Not a promise source but the thing that makes the headline ("affects 412 customers, 3 with contracts saying 30 days") exist at all. Without accounts, the server is a shared catalogue only. | The CRM choice is open (section 11): pick the one the first design partner uses. CSV removes the dependency. |
| 3 | **Support tickets** (one tool, chosen by design partner). | Recurring asks ("7 tickets last month asked for longer refunds") become `review` or `info` evidence. | Advisory only, and noisy. Valuable after 1 and 2 exist to attach it to. |

Deferred, deliberately: sales-call recordings (most sensitive, hardest), Vanta commitments and BuildBetter (partner-dependent integrations; the "incumbents become sources" strategy, but each needs an agreement and an API we have not confirmed), regulations.

### 4.2 How an importer proposes and a human confirms once

```mermaid
flowchart LR
    S[Source document] --> X[Extractor]
    X -->|candidates with quote, locator, confidence| C[(import_candidates: proposed)]
    C --> R[Review screen]
    R -->|confirm / edit| P[(promise revision: active)]
    R -->|reject| D[(rejected, remembered)]
    P --> V[Served to detector via RemoteStore]
    C -. never served .-> V
```

Rules:

- A candidate carries the **exact quote**, the locator (`§4.2`), a confidence score and a suggested `severity`, `scope`, `value` and `owner`. The reviewer sees the quote next to the structured fields and edits them.
- **Confirmed once.** On confirm the promise becomes `active` with `origin: import`, and `promise_sources` links it to the document span. Re-importing the same document yields only new or changed clauses; matches against an existing promise appear as "update this promise?" rather than duplicates; rejected candidates are remembered and not proposed again.
- **Severity is conservative.** Suggested severity is `block` only for clauses from contract or terms documents that state a measurable obligation. Candidates from support or call sources are capped at `review`. A person can raise it.
- **No anchors come from importers.** Anchors are proposed by the coding agent in the repo (`suggest_anchors`) and confirmed in a PR (section 3.4). A confirmed promise with no anchors is listed as not code-enforced.
- Confirming a `block` promise requires the `approver` role (a second person for contract-derived promises is a setting, off by default).

### 4.3 Where models are used, and why that is acceptable

Divina's principle is "no LLM inside Divina". Precisely stated for the hosted product:

| Component | Model? | Reason |
| --- | --- | --- |
| Open-source core: spec, detector, `LocalStore`, MCP server, CLI, Action, `RemoteStore` client | **Never** | Unchanged. The check is deterministic and reproducible. |
| Hosted server: promise storage, API, impact, approvals, audit, reports | **No** | Counts and routing are queries. |
| Hosted importers: turning contract or policy text into candidate promises | **May use a model** | Reading prose clauses is the one job a deterministic parser cannot do. |

This is acceptable because:

1. It runs only in the paid server (or the customer's own deployment), never in the free path, so the open-source promise holds literally.
2. Output is only ever a **proposal**. A person confirms every promise, and each carries its exact source quote, so the reviewer checks a quote, not a model's claim.
3. Nothing a model produced reaches the detector, a finding or a block without that confirmation. A hallucinated clause cannot cause a false alarm because it cannot become active unconfirmed.
4. The model never sees source code, diffs or account data, only the document being imported.
5. Controls: the extractor is recorded on the import row (`model:<id>`); it can be turned off org-wide (manual entry and paste remain); self-hosted can point at the customer's own model endpoint or disable it; the provider and its retention terms are listed as a subprocessor. Which provider and zero-retention terms are **not decided here**.

Document handling by sensitivity: `public` documents are fetched by the server. `restricted` uploads are stored encrypted, visible only to listed groups, and (enterprise) can be extracted in the customer's deployment only. "Clause paste" mode, where a user pastes only the sentences they choose, is the fallback for a company unwilling to upload a contract.

## 5. Approval routing

Trigger: the agent (or CI) has concluded that the promise itself conflicts with a new decision, per the skill: do not "fix", name the owner, escalate. Today it can only say so in chat or a PR comment. Hosted turns that into a routed, recorded decision.

```mermaid
sequenceDiagram
    participant G as Coding agent
    participant S as Server
    participant N as Slack / email / webhook
    participant H as Approver (legal / product / sales)
    participant C as CI check
    G->>S: request_decision(promiseId, summary, proposedChange)
    S->>S: owner -> group (owner_routes); impact counts attached
    S->>N: notify group (link to approval)
    S-->>G: 202 approval id (pending)
    C->>S: poll approval for this PR
    H->>S: approve change / reject / grant exception (+ note)
    S->>S: audit event, new promise revision if approved
    S->>N: notify requester and watchers
    C->>S: re-run: reads decision
```

**Request.** `POST /approvals` with `{ kind, promiseId, findingId?, summary, proposedChange? }`. `summary` is written by the agent in plain language ("changing annual refunds from 30 to 14 days conflicts with Terms §4.2 and three contracts") and the server appends the impact counts and the source citations itself, so the approver is never relying on the agent's description alone.

**Routing.** `promise.owner` → `owner_routes` → group → members with the `approver` role. No route configured: org admins. Routes are per org. A promise's `owner` stays free text exactly as in PROMISES.md.

**Outcomes** (one per approval, `required_decisions` defaults to 1; contract-derived `block` promises can be set to 2):

| Decision | Effect |
| --- | --- |
| Approve the change | New promise revision with the proposed fields (`approval_id` recorded). The PR is no longer in conflict; the promise's source is updated by the approver, who must cite the new decision. |
| Reject | The agent must fix the code (revert to honour the promise). Recorded with the approver's note, which is returned to the agent. |
| Grant an exception | The promise is unchanged; this PR (or until an expiry date) is waived. Exceptions always expire. |

**Effect on the check.** A touched `enforce: true` promise with an open approval keeps the check failing until a decision exists; approve or exception turns it green on re-run, reject keeps it red. A touched promise with no approval is just flagged, as today. Re-run is triggered by the human in GitHub or, if the org has set up the dispatch token, by the server.

**Notifications.** Channels per group: email (v1), Slack incoming webhook (v1), generic webhook (v1). Events: `requested`, `reminder` (after a per-org interval, default to be set after testing), `escalated` (to org admins when unanswered), `decided`. Messages contain the promise id, one-line summary, impact counts and a link; never quoted contract text.

**Audit trail.** Every step writes an `audit_events` row: `approval.requested`, `.routed`, `.notified`, `.decided`, `promise.revised`, `exception.expired`. Rows are append-only and hash-chained (`hash = sha256(prev_hash ∥ canonical row)`), exportable as CSV or NDJSON with the chain for an auditor, who can recompute it. Actor kind is `user`, `token` or `system`; an agent's request records which token and which PR.

Safeguards: no token scope can post a decision, so an agent cannot approve its own request; the requester cannot approve their own approval; exceptions need an expiry.

## 6. Account impact

Goal: "Affects 412 customers, 3 have contracts saying 30 days" in the PR comment and the agent's reply, with no customer data going to the agent, the LLM provider, GitHub or any third party.

**Where the data lives.** Accounts sit in the server's database, loaded by the account-directory importer (CSV or connector). Only fields needed to scope promises are kept: an opaque `external_ref`, a few `attributes` (plan, segment, region), and optionally contract terms. `display_name` is optional; **opaque mode** leaves it empty so the server never holds customer names, and humans click through to their own CRM by `external_ref`.

**How the number is computed (deterministic SQL, no model):**

1. *Population.* A promise's `scope` (`plan = annual`) is matched against `accounts.attributes` by equality on each key. A promise with no scope applies to all accounts. Scope today is a `string = string` map, so this is exactly as expressive as the format; richer scoping would first need a format change.
2. *Overrides.* `promise_account_scope` rows add account-specific facts: `contract_term` with a `value` (`{"refund_window_days":30}`), `commitment` (a sales promise), `exclusion` (this account is outside the promise).
3. *Hypothetical.* If the caller passes the new value (`refund_window_days: 14`), the server counts the accounts for which that value differs from their contract term, which is where "3 with contracts saying 30" comes from.

**Request.** The client has already run the detector locally. It sends only promise ids (and optionally the proposed value):

```json
POST /v1/orgs/acme/impact
{ "promiseIds": ["refund-window-annual"], "proposed": { "refund-window-annual": { "refund_window_days": 14 } } }
```

**What is returned** (counts and citations only):

```json
{
  "computedAt": "2026-12-02T10:01:00Z",
  "promises": [{
    "id": "refund-window-annual",
    "accounts": { "inScope": 412, "withContractTerms": 3, "withCommitments": 1 },
    "conflicting": { "count": 3, "contractValue": { "refund_window_days": 30 }, "sources": ["Contract clause 7.1 (×3)"] }
  }],
  "totals": { "distinctAccountsInScope": 412 }
}
```

| Returned to the client (agent, Action, GitHub comment) | Never returned to machine tokens |
| --- | --- |
| Counts, contract values, citations as clause labels | Account names, `external_ref`, emails, contract text, ARR |

Account identities are visible only in the web app, to a logged-in member whose role and group can see the source connection, and every view of an identified list is an audit event. The `impact:read` scope returns counts; there is no machine scope for identities.

Why this is acceptable: the agent and the model provider behind it receive a number and a contract value, which is the minimum the agent needs to pick the right fix ("apply 14 days to monthly plans, keep 30 for annual"). The comment on GitHub shows the same numbers, which the org controls through the finding settings (it can be set to "counts only" or to "link to Divina, no numbers" for orgs that treat even counts as sensitive; default to be decided with design partners).

Limits stated honestly: the count is only as good as the account data and attribute names (a `plan` attribute must exist and match the vocabulary used in `scope`); a re-identification risk exists when a count is tiny (a "1 customer with this contract" comment on a public repo), so the default for public repositories is "link only".

## 7. Security and deployment

### 7.1 What leaves the customer's environment

| Leaves | Does not leave |
| --- | --- |
| Token, org, project | Source code, diffs, changed lines |
| `RemoteStore` reads (promise ids requested) | File contents, symbol or literal values from the code |
| Findings: promise ids, anchor kind, anchor value and file path that matched, PR reference, commit sha | Account data (the account data travels in the other direction: customer systems to the server, by importer) |
| Agent-written decision summary and proposed change | Anything the user did not ask for: no telemetry in the open-source clients by default |

Paths and anchor strings can themselves be sensitive; a setting `findings.paths: "omit"` reports promise ids only. The agent-written `summary` is free text and could contain code; the client truncates it, and the docs tell agents (via the skill) to describe the conflict in business terms.

### 7.2 Tenancy isolation

- **Cloud:** one Postgres, one schema, row-level security on every tenant table (D6, section 2). The app connects as a non-owner role and runs `set local app.org_id = …` per transaction, derived from the authenticated token or session, never from a request parameter. Isolation tests are part of CI from M1: for each tenant table, an integration test connects as org A and asserts it can read, update and insert nothing of org B, and that a connection with no org set sees nothing.
- **Blobs:** object keys prefixed by org id, encrypted with a per-org data key from a KMS (envelope encryption). Deleting an org's key crypto-shreds its documents.
- **Enterprise option:** dedicated database per tenant, same code, selected by routing on org.
- **Defence in depth to add:** per-org rate limits, separate roles for importers and the API, no cross-org joins in application code (lint rule).

### 7.3 Secrets and PII

| Item | Handling |
| --- | --- |
| Connector credentials (CRM, support tool OAuth) | Stored in the secret manager; the database holds only `secret_ref`. Never returned by any API. |
| API tokens | Only a SHA-256 hash is stored; the secret is shown once; expiry is mandatory; prefix is shown in the UI. |
| Contract and policy text | `restricted` documents encrypted at rest, visible to named groups, access logged. Quotes in `promise_sources` inherit the document's sensitivity. |
| Account PII | Minimised (section 6); opaque mode available; deletion by account or by org (export first, then erase; crypto-shred blobs). |
| Logs | Request logs carry ids and status only; bodies are never logged; log redaction is tested. |
| Model providers | Only importers call one, and only with document text. Listed as a subprocessor; self-hosted can supply its own endpoint or disable it. |

### 7.4 Deployment options and SOC 2

| Option | What it is | Who |
| --- | --- | --- |
| Cloud | Multi-tenant, our infrastructure. | Team plan |
| Self-hosted / private cloud | The same server and web images plus Postgres and an object store, single-tenant, configured with `remote.url`. Own model endpoint or none. Updates by image tag. | Enterprise. The concept notes large companies self-host. |
| Air-gapped | Self-hosted with importers off or pointed at an internal model, GitHub Actions replaced by any CI that runs the CLI. | Enterprise, later |

The open-source clients do not care which one they talk to; that is why the client is open source.

Server licensing is **undecided** (open question). The decision needs to be made before M1 ships anything public, because "source-available server" and "closed server" change what self-hosting customers can inspect.

SOC 2 implications (a young company selling a trust product must expect this question first):

- The hosted cloud holds the most sensitive data a company has (contracts), so most buyers will ask for a SOC 2 report before uploading one. This is the practical reason section 4 starts with public documents and offers self-hosting.
- Controls we need anyway and should build as features rather than policy: audit log (exists in the design), role-based access, per-tenant isolation tests, encryption at rest and in transit, secret management, access reviews, change management through PRs, backup and restore tests, vendor list.
- A Type I report is a point-in-time design review; Type II needs an observation period of months. We should not claim either before we have it. Until then the honest offers are: self-hosted, a written security overview, and pilot terms with a small data scope (public documents plus CSV accounts).
- Dogfooding hook: Divina can own its own promises about data handling ("we never receive source code") as promises with anchors in this repo.

### 7.5 Token scopes

| Scope | Allows | Agent token | CI token | Service token |
| --- | --- | --- | --- | --- |
| `promises:read` | List, get, export | ✓ | ✓ | ✓ |
| `findings:write` | Report findings | ✓ (optional) | ✓ | |
| `findings:read` | Read a finding | ✓ | ✓ | |
| `impact:read` | Counts only | ✓ | ✓ | |
| `approvals:request` | Request a decision, read its status | ✓ | ✓ | |
| `sync:write` | Push anchors, first-connect import | | ✓ | |
| `admin` + `promises:write` | M1 operator publish and import review, including promise edits and candidate decisions | no | no | M1 operator only |
| `admin` | M1 operator account CSV import with an organization-wide token | no | no | M1 operator only |
| `promises:write` | M1 operator anchor replacement | no | no | M1 operator only |
| `admin` | M1 Settings token management via the web app's server-held operator credential | no | no | M1 operator only |
| Approval decisions | Human session | no | no | no |

M1 operator exceptions above are temporary. Remove the token paths for human decisions,
including operator publish, account import, import review, and token management,
once the server supports them through verified human sessions.

The audit chain is tamper-evident against the app role. A database owner can rewrite
events and the checkpoint together. Follow up by periodically exporting the
organization ID, sequence, and chain hash to storage the owner cannot modify and
keying the audit chain with a MAC whose key is held outside the database.

- **Agent tokens**: one per developer or per agent, created in the web app, read-mostly, project-restricted, short default lifetime. A leaked agent token reads promises and counts; it cannot change or approve anything.
- **CI tokens**: project-restricted, stored as a repository secret, or minted per run by exchanging the GitHub OIDC token (no long-lived secret; **Proposed**, M3). `sync:write` is only honoured when the token's project matches and, with OIDC, the run is on the default branch.
- **Service tokens** are for the server's own integrations (reports, exports).

## 8. Free vs paid

Rule: never move a free feature into paid. Paid = touches a business system or involves a second person.

**Free forever (what is on `main` today, plus the clients):**

| Feature | Where |
| --- | --- |
| `PROMISES.md` format, parser, validator, literal-anchor grammar | `packages/spec` |
| `PromiseStore`, `LocalStore`, detector | `packages/core` |
| MCP server and its five tools | `packages/mcp` |
| CLI: `init`, `validate`, `list`, `check` | `packages/cli` |
| GitHub Action: flagging comment, and blocking via `severity: block` + `enforce: true` | `action/` |
| The agent skill | `skills/divina` |
| The `RemoteStore` and `HostedClient` code, and `PROMISES.md` export from any server | `packages/remote-store` |

Blocking a merge on a local promise is free and stays free. What the paid tier adds to a block is who it affects and who can resolve it.

**Paid (each justified by the rule):**

| Feature | Plan | Business system or second person |
| --- | --- | --- |
| Shared promise catalogue and web app | Team | Second person (non-engineers) |
| Importers: documents, account directory, support tickets | Team | Business systems |
| Affected accounts in findings and PR comments | Team | Business system (CRM, billing) |
| Weekly "promises protected" report | Team | Second person (reader outside engineering) |
| Server-side sync with the repo (export PR, anchor push) | Team | Second person |
| Approval routing and notifications | Enterprise | Second person |
| Audit trail export | Enterprise | Regulators and second person |
| Per-source permissions | Enterprise | Second person |
| Self-hosted or private cloud, SSO | Enterprise | Business system |

Any new feature gets this test at design time. A feature that fails both halves (touches no business system, involves no second person) is free by default.

**Pricing hypotheses** (hypotheses only; not validated, no numbers chosen):

| # | Hypothesis | How to test |
| --- | --- | --- |
| H1 | The Team plan is priced per connected repo or per active project, not per developer, because agents commit and developer counts mislead. | Ask design partners which they would accept; look for resistance to per-seat. |
| H2 | Non-engineering viewers (legal, CS, product) are free or cheap to keep the catalogue shared; value is in having them in. | Check whether seat pricing for them reduces adoption in pilots. |
| H3 | Enterprise is an annual contract priced on deployment (self-hosted) plus approval and audit features, not on volume. | Interview two compliance buyers. |
| H4 | The upgrade moment is the first business system connected, or a second person added (from the concept doc). | Measure which action precedes the first paid conversion. |

## 9. Frontend

Next.js app in `apps/web`, shadcn/ui, initialised with:

```sh
pnpm dlx shadcn@latest init --preset b0 --template next
```

(Command as specified in the task; not run while writing this design, so the generated layout is unverified. `apps/*` must be added to `pnpm-workspace.yaml`, which today lists only `packages/*` and `action`.)

The web app talks to `apps/server` over the same `/v1` API using session auth. It holds no business logic; it is a client. Layout: left nav (Promises, Findings, Approvals, Sources, Report, Settings), org and project switcher at the top, a count badge on Approvals.

### 9.1 Promise catalogue (`/promises`)

```
┌ Promises ─────────────────────────────────────────── [ + New ] [ Export PROMISES.md ] ┐
│ Search [__________]  Owner [all ▾]  Severity [all ▾]  Anchored [all ▾]  Project [web ▾]│
├──────────────────────────┬────────┬────────┬──────────────┬───────────────┬───────────┤
│ Promise                  │ Sev.   │ Owner  │ Source       │ Accounts      │ Code      │
├──────────────────────────┼────────┼────────┼──────────────┼───────────────┼───────────┤
│ refund-window-annual     │ block ⛔│ legal  │ ToS §4.2 +1  │ 412 (3 terms) │ ✓ confirmed│
│ uptime-sla               │ block  │ platf. │ MSA §9       │ 58            │ ⚠ no anchors│
│ onboarding-call-acme     │ review │ sales  │ call 12 Nov  │ 1             │ ✓ confirmed│
└──────────────────────────┴────────┴────────┴──────────────┴───────────────┴───────────┘
 Row click → detail drawer: fields as in PROMISES.md · revision history · source quotes
 (with link to the document) · anchors per project (read-only) · accounts in scope ·
 findings that matched in the last 90 days · [Edit] (creates a revision)
```

The "Code" column makes the gap visible: a promise with no confirmed anchors is not checked against code at all.

### 9.2 Finding / PR view (`/findings/[id]`)

```
┌ PR acme/web#912  "refund window 30 → 14"  by agent        reported by CI · 2 min ago ┐
│ Affects 412 accounts · 3 with contracts saying 30 days                              │
│                                                                                     │
│ ⛔ BLOCK  refund-window-annual   rev 7   owner legal                                 │
│    Why touched: literal "30 near refund" in src/billing/refunds/policy.ts           │
│    Source: Terms §4.2 · Contract clause 7.1 (×3)                  [Open promise]    │
│    Approval: ⏳ pending with Legal since 14:02            [Open approval]           │
│ ⚠ REVIEW  onboarding-call-acme   rev 2   owner sales   · 1 account                  │
│                                                                                     │
│ Agent's note: "Apply 14 days to monthly plans only…"                                │
│ [ View on GitHub ]                                                                  │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

Shows only what the server received: promise ids, anchor reasons (kind, value, path), not changed lines. Identified accounts show only to roles that may see them.

### 9.3 Approvals inbox (`/approvals`)

```
┌ Approvals ── [Pending 3] [Decided] [Mine] ──────────────────────────────────────────┐
│ ⏳ Change refund-window-annual 30→14d      legal    from PR acme/web#912    2h  ›   │
│ ⏳ Exception: uptime-sla for PR #877       platform from agent session      1d  ›   │
│ ⏳ Confirm 6 imported promises (ToS)       legal    importer                3d  ›   │
├─────────────────────────────────────────────────────────────────────────────────────┤
│ Detail: summary (agent) · impact counts · source quotes · proposed diff of fields  │
│ Note [____________________]   ( Approve change )  ( Grant exception, until [date] ) │
│                                ( Reject )                                          │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

Import review (section 4.2) uses the same inbox, so legal has one place to go.

### 9.4 Sources (`/sources`)

```
┌ Sources ─────────────────────────────────────────────────────── [ + Add source ] ┐
│ Documents      Terms of Service (public URL)   synced 2h ago   14 clauses → 11 ✓ │
│                Acme MSA (upload, restricted)   visible: Legal   9 clauses → 9 ✓  │
│ Accounts       customers.csv                   2026-11-30      1,204 accounts     │
│ Support        (not connected)                                                    │
├───────────────────────────────────────────────────────────────────────────────────┤
│ Import review: left = quoted clause, right = proposed promise fields (editable)   │
│ [ Confirm ] [ Edit ] [ Reject ]    "Merge into refund-window-annual?"             │
└───────────────────────────────────────────────────────────────────────────────────┘
```

Each source shows its sensitivity and who can see it. The extractor used (manual, CSV, or model id) is shown on every import.

### 9.5 Weekly "promises protected" report (`/report`, also emailed)

```
┌ Week of 23 Nov ───────────────────────────────────────────────────────────────────┐
│  PRs checked 46     Promises touched 9     Stopped before merge 4                  │
│  Accounts that would have been affected: 600 (distinct)                            │
│  ─ 4 changes protected ──────────────────────────────────────────────────────────  │
│  • #912 refund 30→14 · 412 accounts · decided: rejected by Legal                   │
│  ─ Awaiting a decision (2) · Promises with no code anchors (5) · Expiring exceptions│
└───────────────────────────────────────────────────────────────────────────────────┘
```

"Stopped" means a finding that ended in a code fix or a rejected decision, not a flagged PR that merged anyway. Defined from `findings` and `approvals` data, never estimated. If the definition cannot be computed from recorded events it is not shown.

### 9.6 Settings and tokens (`/settings`)

```
┌ Settings ── Organisation · Members & groups · Routing · Tokens · Projects · Privacy ┐
│ Tokens   [ + New token ]                                                            │
│  name        kind   scopes                       project   expires    last used     │
│  ci-web      ci     promises:read, findings:*,   web       90 days    2h ago   [⋯]  │
│              sync:write, impact:read                                                │
│  shreyas-agent agent promises:read, impact:read  all       30 days    today    [⋯]  │
│ Routing   owner "legal" → group Legal · owner "sales" → group Sales                 │
│ Privacy   Finding paths: send / omit   Public-repo comments: link only              │
│           Account names: store / opaque   Extraction model: on / off                │
│ Connect repo: copy `divina.json`, set DIVINA_TOKEN                                  │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

New tokens show the secret once with a ready-to-paste `divina.json` snippet and CI secret instructions.

## 10. Build plan

Directories (**Proposed**; `apps/*` needs adding to `pnpm-workspace.yaml`):

| Path | Contents |
| --- | --- |
| `packages/remote-store` | Open source. `RemoteStore`, `HostedClient`, `resolveConfig`, `createStore`, and the shared store conformance test suite. |
| `apps/server` | HTTP API, importers, workers, migrations (`schema.sql` becomes migration 0001). Node + TypeScript, Postgres. |
| `apps/web` | Next.js + shadcn/ui front end. |

| Milestone | Ships | Where | Testable how |
| --- | --- | --- | --- |
| **M0: contract** | `RemoteStore` and config resolution against a small in-memory fixture server (list, get, pagination, ETag, 304, errors). A **conformance suite** that runs the same assertions against `LocalStore` and `RemoteStore`. | `packages/remote-store` (+ a test-only fixture server) | The conformance suite passes for both; a mock-server test covers cursors, `If-None-Match`, offline `snapshot` fallback, and "token alone does not switch store". |
| **M1: real server, read path** | Postgres schema, orgs, projects, tokens, `promises` + revisions, `GET promises`, `GET export`, RLS. `divina-mcp`, CLI and Action switch via `createStore`. Promises created through an admin API or `sync/import`. | `apps/server`, small edits in `packages/mcp`, `packages/cli`, `action/` | Cross-tenant isolation tests; the conformance suite against the real server; an end-to-end: `store: remote` MCP returns the same results as local for the example PROMISES.md. |
| **M2: sync + catalogue** | `sync/import`, `PUT anchors`, export PR Action mode, base-hash conflict rule and `repo_edit` approvals (stubbed UI). Web app: login, catalogue, promise detail, settings and tokens. | `apps/server`, `apps/web`, `action/` | Round trip: export → edit anchors in PR → push → server shows confirmed anchors. A conflict fixture: edit `severity` in the file, assert server wins and an approval appears. |
| **M3: findings, accounts, impact** | Findings ingest, the PR view, accounts CSV importer, impact endpoint and Action comment enrichment, `get_impact` tool, weekly report, GitHub OIDC exchange. | `apps/server`, `apps/web`, `packages/remote-store`, `action/`, `packages/mcp` | Golden tests on impact queries (counts, contract-term mismatch, scope absent); an assertion that no response to a machine token contains `display_name` or `external_ref`. |
| **M4: document importer** | Public-URL and upload importer, extraction (model) behind a flag, review UI, source quotes, sensitivity and per-source visibility. Support-ticket importer behind a flag. | `apps/server` (worker), `apps/web` | Fixture documents with known clauses: measure extraction recall and precision as numbers kept in the repo; a test that unconfirmed candidates are never served by `GET promises`. |
| **M5: approvals, audit, self-hosted** | `request_decision` and `decision_status`, routing, notification channels, exceptions, audit export with chain verification, self-hosted compose bundle. | `apps/server`, `apps/web`, `packages/mcp` | A scripted flow agent → approval → decision → check turns green; chain verification detects a tampered row; the same bundle boots and passes the M1 suite single-tenant. |

**The first thing to build:** the M0 conformance suite plus `RemoteStore` against a fixture server. It is small, it needs no database or product decision, it proves D1 (the interface really is enough) and it will reveal early whether `PromiseStore` as frozen needs anything. A secondary reason: it is the part that is open source and visible, so it can ship and earn trust while the server is built.

Spike alongside M0 (a day, throwaway): run the shadcn init command in `apps/web` and confirm the generated structure works in this pnpm workspace.

What each milestone deliberately leaves out: GitHub App, hosted `/mcp`, sales-call and Vanta importers, web-edited anchors, regulations, billing. Billing and plan enforcement need their own design before the first paid customer (not covered here).

## 11. Open questions and risks

### 11.1 The unknowns the concept already names

| Question | What we know | What we will do |
| --- | --- | --- |
| **Who pays first**: engineering leadership, or customer success and compliance? | Unknown. The concept says both can pay and need different views. | The design serves both without choosing: PR check and tokens for engineering, inbox and report for business. The v1 order (M3 before M5) puts the engineering-visible value first because the free tier already reaches engineers; the first design partner tells us whether to reorder M5 earlier. Ask in discovery who signs the budget, and watch who opens the weekly report. |
| **Which source first** | Unknown. | Documents first, because they carry the blocking promises and can start from public pages with no data sharing. Accounts second because the headline needs them. Support third. Revisit after the first partner imports. |
| **Will companies share contracts with a young company?** | The concept calls this the real test. | Do not make it a prerequisite: public documents, clause paste, opaque accounts, self-hosted from day one, small pilot data scope. We learn the real answer by measuring how many partners upload a `restricted` contract within the pilot, and say so honestly if it is none. |

### 11.2 Risks from this design

| Risk | Why | Mitigation or decision needed |
| --- | --- | --- |
| Extraction accuracy | A wrong or missed clause erodes trust. Missed clauses are invisible. | Human confirms everything; recall and precision measured on fixtures; show "clauses not turned into promises" so omissions are visible. |
| False alarms from imported promises with weak anchors | The concept's biggest risk. Imports make many promises fast; anchors lag. | Imported promises are not enforced until anchors are confirmed in the repo; "no anchors" is a first-class state. |
| Sync complexity | Two writers, git as transport. | Disjoint field ownership (D3); one export PR; base hash; conflicts become approvals, not silent merges. Needs the M2 fixtures before anything else is built on it. |
| Scope is a `string = string` map | "Plan = annual" matches only if the account's attribute vocabulary lines up. | Show unmapped scope keys in the UI; do not extend the format here. Any richer scoping is a spec change. |
| Count sensitivity in public repos | Counts in a comment can reveal customer facts. | Default "link only" for public repos (section 6). |
| Agent-written summaries may contain code or secrets | Free text leaves the machine. | Truncation, skill guidance, org setting; treat as untrusted input on the server. |
| GitHub only | The Action and the export PR assume GitHub. | The server API is host-neutral; other hosts mean other clients, not server changes. Out of v1. |
| Server licence | Affects trust and self-hosting. | **Decided (2026-12-04): AGPL-3.0-only** for the server, importers and web app; the open-source core stays MIT. Its network-use clause (section 13) is what covers someone running a modified server as a service. Contributor terms (CLA or DCO) are still open. |
| SOC 2 timing | Buyers will ask early. | Section 7.4. Do not claim it before it exists. |
| Being absorbed as a feature (Vanta etc.) | From the concept. | Own account impact and code mapping; keep export available; the open format is the hedge. |
| Free tier gets too little reach | If hosted is the only way to see accounts, the free product stays single-player. | That is the intended line; it is only safe because nothing currently free moves. Review quarterly against the section 8 rule. |

### 11.3 Things in the repo that this design touches, and do not yet match

- `PLAN.md` calls the remote auth model open. Section 1.4 and 7.5 propose an answer; `PLAN.md` was not edited (outside this task's paths).
- `docs/architecture.md` shows `RemoteStore (hosted, later)`; no change needed.
- No config file (`divina.json`) or `DIVINA_STORE` variable exists yet. Only `DIVINA_PROMISES`, `--file` and `promises-path` exist today.
- Hosted MCP tools (`get_impact`, `request_decision`, `decision_status`) do not exist. The five current tools are unchanged by this design.

## Status vs design

The sections above record the design. Use the [server reference](../../apps/server/README.md), [client reference](../../packages/remote-store/README.md) and this appendix for the implementation on main. [Versioned migrations](../../apps/server/migrations) are the running schema. [schema.sql](schema.sql) is the design sketch.

### Milestones M0–M5

| Milestone | Built and exercised | Differences and remaining work |
| --- | --- | --- |
| M0 · Store contract | `RemoteStore`, shared config, local and remote conformance suites, pagination, validators and offline fallback. | A token alone leaves the store local. The default cache is `~/.cache/divina`. A network failure can use the last cached list then the local file. Use `remote.onUnavailable: "fail"` for strict reads. |
| M1 · Server and read path | Fastify, Postgres migrations, scoped hashed tokens, RLS and integration tests, published promise reads and export, admin API publication, remote read support in CLI, MCP and Action. | Creation and update use scoped API operator credentials. The API sends `X-Divina-Format: 0`. The design's informational server-version header is unimplemented. Local stdio MCP remains the entry point, with no hosted `/mcp` endpoint. |
| M2 · Sync and catalogue | Markdown export with base hash, `POST /sync/import`, per-promise `PUT /promises/{id}/anchors`, CLI status/pull/push, Action export PR, `repo_edit` conflicts, web catalogue/detail/settings/tokens. | Sync reports unknown IDs and publishes known anchor updates. It does not publish a new repo promise on first connect. The separate `mode: export-pr` workflow runs on schedule or manual dispatch, writes `divina/promises-sync`, and does not push anchors after merge. The web app uses interim sealed API-token sign-in. |
| M3 · Findings, accounts and impact | Finding ingest/list/detail, CSV account import, project and org impact, `get_impact`, CLI and MCP reporting, Action finding reports and impact/approval context. | Project impact defaults to link-only. Count output and preview limits are described below. Web PR view, named account view, weekly report, GitHub OIDC and connected account sources are open. |
| M4 · Document import | Uploaded text and public HTTPS text/Markdown/HTML sources, flagged extraction, quoted candidates, edit/confirm/reject endpoints and audited review events. Recorded responses cover the pipeline and eval harness. | Uses an in-process queue and operator bearer. The URL fetcher and fake-model pipeline have automated coverage. Real-model quality and cost are unverified. PDF/DOCX parsing, a review UI, group-based source visibility, app-level encryption of source text, support-ticket integration and a durable worker are open. |
| M5 · Approvals, audit and self-hosted | Machine requests/status, human decisions via provisioned sessions, routing, temporary exceptions, queued signed webhooks, audit CSV/NDJSON and chain verification. Compose files and runtime grants exist, with the grant file applied by the migrator. | Approvals and exceptions are displayed in the Action when linked to a matching finding. They leave the check's enforcement result unchanged. Human inbox, SSO or magic links, external audit checkpoints and native notification integrations are open. Live webhook delivery and image build/Compose boot remain unverified. |

### Decisions D1–D8

| Decision | Implementation and limits |
| --- | --- |
| D1 · Store boundary | `PromiseStore` remains `list/get`. `RemoteStore` supplies promise reads and `HostedClient` supplies hosted operations. Remote mode registers four extra stdio tools, including `report_finding`. |
| D2 · Detector locality | CLI, MCP and Action match diffs on the developer's machine or CI runner. Hosted requests can carry promise IDs, paths, anchors and PR/ref metadata. The shipped reporters omit changed lines and excerpts. The raw finding endpoint allows an optional one-line redacted excerpt up to 120 UTF-8 bytes and rejects diff markers, control characters and code fences. Keep code out of all free-text metadata. |
| D3 · Ownership and scopes | Server owns business fields and membership. The sync merge preserves repository anchors on pull and export PR, and push uses `sync:write`. Operator `promises:write` may also replace anchors. Publish/edit and candidate review need `admin` plus `promises:write`. Account CSV needs an org-wide `admin` token. Settings token management uses `admin`. Approval decisions/routing and audit require provisioned human sessions. The web app's eight-hour sealed API-token cookie differs from the proposed OIDC or magic-link human identity and cannot authenticate those routes. |
| D4 · Human confirmation | Pending candidates stay outside the published promise reads. An operator confirms the candidate and publishes a promise with neither enforce nor anchors set. Models only run in extraction, which defaults off. A review UI and role-based candidate approval remain open. |
| D5 · Counts-only impact | Machine results contain counts or a link, without account identities, contract values or citations from the richer design example. The project floor defaults to 5 and suppresses both in-scope and conflicting counts below the floor, including zero, as strings such as `"<5"`. Floor 0 disables suppression. Org counts use the highest floor of the promise's projects. Org-wide preview takes declared value keys only and allows 20 requests per token and promise per UTC hour. The Action hides counts in public PRs unless explicitly enabled, and project link-only mode remains respected. |
| D6 · Deployment and security | Tenant RLS, restricted runtime grants and Postgres integration tests are in place. The Compose bundle contains Postgres, migration, API, web and proxy services. Runtime webhook signing secrets are AES-256-GCM ciphertext under `DIVINA_WEBHOOK_ENCRYPTION_KEY`. Signatures use `X-Divina-Signature: t=<unix-seconds>,v1=<hex>`, with HMAC-SHA256 over `timestamp.deliveryId.` followed by the exact body bytes. Receivers verify freshness and deduplicate `X-Divina-Delivery`. Local configuration and grants checks exist. Container and live-receiver checks remain open. The audit chain detects row or tail tampering under the runtime role, while an owner who rewrites both the rows and checkpoint can evade verification. |
| D7 · Export | `promises:read` provides Markdown or JSON export, with no billing gate in the API. New Markdown exports can record a three-way baseline, retained in the dedicated `sync_baselines` store for 90 days under enabled maintenance. Plans and billing are unimplemented. |
| D8 · Source order | Documents and account CSV are implemented. The first source for a pilot is still an owner decision. CRM/billing connectors and support ticket ingestion remain open. |

See [PLAN.md](../../PLAN.md) for verification and owner decisions, and the [security review](../security/server-review.md) for finding statuses.
