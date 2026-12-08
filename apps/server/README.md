# Divina hosted server

**Private, `AGPL-3.0-only`, not published to npm.** Run it from this repository (the open-source packages are the ones on npm). It has not been deployed anywhere.

The API serves published promises and project anchors, with repository sync, findings, account CSV and impact, approvals, audit and document import. The detector runs in the client. The server uses Fastify for routing, content parsing, body limits and JSON logging, and `pg` for explicit SQL and transaction control. Numbered SQL migrations keep ownership and row-level security visible at the database boundary.

## Run locally

Use Node 20 or later and PostgreSQL 16 or later. Run the commands from the repository root. Export the connection URLs in your shell using the names in [.env.example](.env.example).

1. Create a dedicated database and a login role named `divina_app` with no superuser, role-creation, ownership or RLS-bypass privileges. Set its password with `\password divina_app` in psql.
2. Set `DATABASE_ADMIN_URL` to an operator login with privileges to own the schema and bypass RLS. Build the workspace and apply the migrations.

   ```sh
   pnpm install --frozen-lockfile
   pnpm build
   pnpm --filter @getdivina/server migrate
   ```

3. Apply the [current runtime grants](../../infra/scripts/runtime-grants.sql) to the migrated database as the operator. The SQL below is the historical M1 subset. The runtime grants file supersedes all incremental grant examples on this page.

   ```sql
   grant usage on schema public to divina_app;
   grant select on orgs, projects, api_tokens, promise_sources,
     promises, promise_revisions, promise_anchors, idempotency_keys to divina_app;
   grant insert on promises, promise_revisions, promise_anchors, idempotency_keys to divina_app;
   grant update (current_rev) on promises to divina_app;
   grant update (response) on idempotency_keys to divina_app;
   ```

4. Run bootstrap from the operator shell. It creates the org and project if needed and prints a new project-restricted token once. The default lifetime is 30 days. Store the output in your secret manager. Run bootstrap again with explicit read-only scopes to issue a detector token. Add `org-wide` as the last argument to issue an organization-wide token, which is what [token sign-in](#human-sessions) requires.

   ```sh
   pnpm --filter @getdivina/server bootstrap acme web
   pnpm --filter @getdivina/server bootstrap acme web promises:read 7
   pnpm --filter @getdivina/server bootstrap acme web promises:read,admin 1 org-wide   # to sign in to the web app
   ```

5. In the server process, set `DATABASE_URL` to the runtime login and start Fastify. The default bind address is `127.0.0.1:3000`. Terminate HTTPS at the reverse proxy for remote deployments.

   ```sh
   pnpm --filter @getdivina/server start
   curl http://127.0.0.1:3000/healthz
   ```

The runtime checks that its Postgres role is subject to RLS. Tokens carry public org and token UUID selectors and a randomly generated secret. The server initially sets the candidate tenant locally to look up the token, then verifies its SHA-256 hash with a constant-time comparison. Every resource query runs in that same transaction under the verified tenant, with the requested org and project checked against the credential. The database stores the hash and a display prefix. Each token expires and can be revoked through token management or by the database operator. Request logs contain generated request IDs and response statuses. Rate limits are per token per server process, at 600 requests per minute.

## API

Project routes are under `/v1/orgs/{org}/projects/{project}` and use `Authorization: Bearer <token>`.

| Route | Access | Behavior |
| --- | --- | --- |
| `GET /promises` | `promises:read` | Returns `{ items, nextCursor }` ordered by promise ID. Supports `limit` (default 100, max 500), `cursor`, `owner`, `severity` and `updated_since` (RFC 3339). |
| `GET /promises/{id}` | `promises:read` | Returns a PromiseRecord with revision metadata. |
| `GET /export` | `promises:read` | Returns `{ items }` as JSON or a PROMISES.md file with `Accept: text/markdown`. |
| `POST /promises` | Human session, role `admin` or `editor` (API tokens get `403 human_required`) | Publishes a confirmed PromiseRecord, returns `201` and a Location header. Accepts `Idempotency-Key` for safe retries. |
| `PUT /promises/{id}` | Human session, role `admin` or `editor` | Replaces the record with a new revision and returns `200`. Body and path IDs must match. |
| `GET /healthz` (server root) | Public | Checks database connectivity. Health probes do not consume the pre-auth address budget. |

Publication is an operator write, so it needs a [human session](#human-sessions) with the `admin` or `editor` role. An API token is refused with `403 human_required`, whatever its scopes. The detector and export read active promises with a project anchor revision. An administrator or editor may supply the project's anchors when publishing or editing. The optional `anchors.confirmed` flag describes review of those anchors. An active record can also have no anchor fields.

Writes accept a JSON PromiseRecord within 64 KiB. Each record must serialize to PROMISES.md v0 and reparse without changes. For example, the current format interprets `value` strings such as `"42"` as numbers, so the API rejects those values. Collection validators cover the project's complete revision set and stay consistent across pages. Read responses support `If-None-Match`. Errors use RFC 9457 JSON with a stable `code`. Rate-limited responses include `Retry-After`.

## Test using Postgres

Build the workspace first so the test can load the compiled `@getdivina/spec` and `@getdivina/remote-store` packages. For tests, set `DATABASE_URL` to a **test operator** login that can create databases and login roles. The test suite creates a uniquely named database and role, starts the HTTP server in the test process, runs the RemoteStore conformance suite using [the example promises](../../examples/PROMISES.md), and removes the database and role afterward.

```sh
pnpm build
DATABASE_URL=postgresql://localhost/postgres pnpm --filter @getdivina/server test
```

Use a connection URL with a username and password if your local instance requires them. With `DATABASE_URL` unset the integration suite prints a skip message locally. CI requires the URL and uses a PostgreSQL 16 service.

## Repository sync

The current [runtime grants](../../infra/scripts/runtime-grants.sql) include sync access. The SQL below describes the earlier incremental grants.

```sql
grant select (org_id, owner, group_id) on owner_routes to divina_app;
grant select (id, org_id, promise_id, kind, status, proposed_change, requested_by, requested_at)
  on approvals to divina_app;
grant insert (org_id, kind, promise_id, summary, proposed_change, routed_group_id, requested_by)
  on approvals to divina_app;
grant select (org_id, seq, hash), insert on audit_events to divina_app;
grant usage on sequence audit_events_seq_seq to divina_app;
```

### Read the sync base

`GET /export` returns `X-Divina-Base-Hash` with either representation, including on a `304`. Save that hash with the exported file and send it on import. It identifies the project's server-owned promise revisions. Anchor-only updates leave it unchanged. The regular HTTP ETag still validates the selected representation.

Markdown exports include a parser-safe `<!-- divina:sync rev=… base=… -->` comment per promise. It shows the business revision and a short hash of its business fields. The project base passed to import uses the full hash from the response header.

### Import a repository file

`POST /sync/import` requires `sync:write`. Send `Content-Type: text/markdown` with the file as the body and `X-Divina-Base-Hash` with the last export's base. For JSON, send `{ "baseHash": "...", "markdown": "..." }` or `{ "baseHash": "...", "promises": [...] }` with plain PromiseRecords. A file without an export base can omit the hash. Its business fields are compared with the current server fields.

The response contains `status`, `baseHash`, `stale`, `changedOnServer` and `items`. `changedOnServer` contains the sorted promise IDs whose business revisions or project membership differ from a known base. Each item has the promise `id` and a status of `unchanged`, `updated`, `conflict` or `unknown`. Known items include `anchorRevision`. A conflict includes `approvalId`, `anchorsUpdated` and the edited `fields` as `{ server, repo }` pairs. An optional field's absence is represented by `null` in a pair.

The file controls anchors and their confirmation. A changed set creates a project anchor revision. An edited business field creates a pending `repo_edit` approval routed through the server-side owner mapping when available. The server keeps its business value. On a stale base, differences caused solely by server edits appear in `changedOnServer` without creating an approval. Unknown IDs appear in the response without creating records. Reimporting the same export returns `unchanged`.

An unrecognized base returns `409 unknown_base_hash` with the current hash in `X-Divina-Base-Hash`. Markdown validation errors return `400` with `PROMISES.md:<line>` diagnostics.

### Replace the anchors for one promise

`PUT /promises/{id}/anchors` accepts a token with `sync:write` (the CI and CLI machine path) or a human session with the `admin` or `editor` role. A token with only `promises:write` is refused (`403 insufficient_scope`). Send `{ "anchors": { ... } }` to replace the project's anchors or `{ "anchors": null }` to clear them. Use the numeric `X-Divina-Anchor-Revision` from `GET /promises/{id}` as a quoted `If-Match` value, for example `If-Match: "1"`. The route returns `{ id, anchors, revision }` and an ETag for the returned anchor revision. A missing precondition returns `428`. A stale revision returns `412` with the current anchor ETag.

Both sync writes accept `Idempotency-Key` and use the 64 KiB request limit. JSON requests can include `repoSha` (a full Git commit SHA) and `confirmedBy` (the reported commit author). A new confirmed anchor revision records the reported provenance and appends an `anchors.confirmed` audit event attributed to the authenticated token. The optional author is provenance.

## Weekly reports

Weekly reports use the project prefix `/v1/orgs/{org}/projects/{project}/weekly-report`. All endpoints require an organization admin human session. Apply the latest migration and [runtime grants](../../infra/scripts/runtime-grants.sql), and set the same `DIVINA_WEBHOOK_ENCRYPTION_KEY` on every server instance.

| Method and path relative to the prefix | Behavior |
| --- | --- |
| `GET` at the prefix | Returns the schedule with `nextDueAt`, or `404` before setup. |
| `PUT` at the prefix | Replaces the schedule and delivery settings. |
| `POST /runs` | Queues a report and returns `202` with its metadata and a `Location` header. Send no body and include an `Idempotency-Key` of 1 to 128 visible ASCII characters. Reuse the key to retrieve the same run. Manual reports can run while automatic scheduling is disabled. |
| `GET /runs` | Returns up to 50 run summaries, newest first. Pass `nextCursor` as `?before=<run-id>` to get the next page. |
| `GET /runs/{id}` | Returns run metadata plus the saved JSON `report` and `markdown`. |

To configure the project, send a JSON object like the following. On initial setup, also send `secret` as 32 random bytes encoded in unpadded base64url. Configure the same signing secret at the receiver. Later updates can omit `secret` to keep it. API responses contain only the schedule and routing details.

```json
{
  "enabled": true,
  "day": 1,
  "hour": 9,
  "timezone": "America/New_York",
  "webhookUrl": "https://notifications.example.com/divina",
  "recipients": ["operations@example.com"]
}
```

`day` uses 0 for Sunday through 6 for Saturday. `hour` uses the 24-hour clock. The first run is the next occurrence in the selected timezone. When daylight saving skips the configured hour, the run moves forward by the offset change. When the hour repeats, it runs once at the later occurrence. The five-second maintenance poll catches up on overdue slots after a restart. Changes to day, hour or timezone reschedule from the current time. Setting `enabled` to false stops automatic scheduling. Queued runs use the destination, recipients and secret configured when a worker claims delivery.

The webhook uses the [existing HTTPS signature protocol](#hardening). The JSON payload contains `event: "weekly_report"`, `runId`, `org`, `project`, `recipients`, `report` and `markdown`. The run UUID is the `X-Divina-Delivery` value. Recipients are optional routing addresses for the webhook receiver, which handles any email delivery.

- Coverage counts active project promises and how many have one or more detector anchors. Confirmed coverage also requires the latest project anchor revision to be confirmed.
- New findings were recorded within the reporting interval, inclusive of its start and exclusive of its end. Resolved findings had every linked approval requested by the end of that interval close before its end, with a human decision on at least one. The last closure must fall within the interval. A manual run covers the previous 168 hours. A scheduled run covers the interval between consecutive slots.
- Expiring exceptions are active approvals for the current promise revision and expire in the next 168 hours. Stale sources are project documents that have gone 30 days without an update or are past their effective end date in UTC. Coverage, expiring exceptions and stale sources reflect the report's generation time.
- Each section includes a total and up to 100 items. Delivery includes identifiers, timestamps, finding severity and source staleness reason. It excludes document titles and text, finding excerpts, approval notes and account data.

The server records a run before attempting delivery and makes at most one outbound attempt per run. History shows `queued`, `sending`, `sent`, `failed` or `unknown`, along with the outcome and HTTP status when available. A transport error or an interrupted attempt has an unknown delivery outcome. After one minute the worker marks abandoned claims `unknown`. If the encryption key is absent, queued deliveries wait for a server with the key. Inspect the receiver before triggering a replacement for a run with an unknown outcome, and use a fresh manual key for the replacement.

## Findings and account impact

| Route | Required bearer access | Response |
| --- | --- | --- |
| `POST /v1/orgs/{org}/projects/{project}/findings` | `findings:write` for the project | `201`, a finding, and its `Location`. |
| `GET /v1/orgs/{org}/projects/{project}/findings` | `findings:read` for the project | `{ items, nextCursor }` ordered newest first. Use the opaque `cursor` from `nextCursor`, which is `null` on the last page. Filters are `repo`, `pr_ref`, `ref`, `severity`, and `promise`. The default `limit` is 100 and the maximum is 500. |
| `GET /v1/orgs/{org}/projects/{project}/findings/{id}` | `findings:read` for the project | The finding with that UUID. |
| `POST /v1/orgs/{org}/accounts/import` | Human session, role `admin` | `200` and `{ "imported": 4 }` for a four-row CSV. |
| `GET /v1/orgs/{org}/projects/{project}/impact?promises=a,b,c` | `impact:read` for the project | Counts for current project promises when enabled, or a link-only response. Use this route for repository integrations. |
| `GET /v1/orgs/{org}/impact?promises=a,b,c` | Organization-wide `impact:read` | Counts for current org promises. |
| `POST /v1/orgs/{org}/impact` | Organization-wide `impact:read` | The same counts with an optional hypothetical override. |

An organization-wide token has no project restriction. Bootstrap issues project-restricted tokens. Operators can issue organization-wide tokens using `issueToken(pool, orgId, null, scopes)` from the server bootstrap module.

Migration 0020 introduces findings and impact. The [current runtime grants](../../infra/scripts/runtime-grants.sql) cover these routes. The SQL below is the historical subset.

```sql
grant select on accounts, promise_account_scope, findings, finding_matches, check_idempotency_keys to divina_app;
grant select (org_id, id, finding_id, status, requested_at) on approvals to divina_app;
grant insert on accounts, findings, finding_matches, check_idempotency_keys to divina_app;
grant update (display_name, attributes, synced_at) on accounts to divina_app;
grant update (response) on check_idempotency_keys to divina_app;
```

### Finding payloads

```json
{
  "repo": "acme/web",
  "prRef": "acme/web#12",
  "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "via": "action",
  "severity": "review",
  "verdict": "Check whether the annual refund terms still apply.",
  "matches": [{
    "promiseId": "refund-window-annual",
    "reasons": [{"kind": "file", "path": "src/refunds.ts", "anchor": "**/refunds.ts"}]
  }]
}
```

Send `repo` as `owner/name` and at least one of `prRef`, `ref`, or `headSha`. Use `action`, `agent`, or `cli` for `via` and `ok`, `info`, `review`, or `block` for the reported `severity`. The server derives `reportedBy` from the authenticated bearer as `token:<uuid>`. A finding records a client outcome. It has no effect on merge enforcement.

Finding requests use JSON and are capped at 64 KiB. Each request supports up to 100 distinct project promise IDs and up to 20 reasons per match. Reason kinds are `file`, `symbol`, `key`, and `literal`. To omit paths and anchors, send an empty `reasons` array. Text fields are single-line UTF-8. The limits are 256 bytes for `repo`, `ref`, and `anchor`, 280 for `prRef`, 512 for `path`, and 2,048 for the optional `verdict`. A commit SHA is 40 or 64 hexadecimal characters.

Send only detector metadata and describe verdicts in business terms. The server rejects unknown fields at every nesting level, including `diff`, `patch`, and `files`, and rejects oversized text. Existing clients can still submit a valid legacy `excerpt` of up to 120 UTF-8 bytes for request compatibility. New writes discard it and all raw finding responses omit it, including reads of existing findings and idempotent replays. Old stored excerpts remain subject to database retention. Clients must display verdicts and reason text as plain text and escape them for the destination.

A finding contains the submitted fields, `id`, `reportedBy`, `createdAt`, and `approvalState` (an array of linked `{ id, status }` records). Unset optional finding fields are `null`. Matches are sorted by promise ID and include the published `promiseRev` selected when the server accepted the report. The response includes the `impact` snapshot only with `impact:read` and applies the project's current exposure policy on every read. For each token and project, a repeated `Idempotency-Key` with the same report yields the original finding ID and its current representation. A different report under the same key returns `409`.

### CSV format

```csv
id,display_name,plan,region,term.refund_window_days
opaque-001,,annual,au,30
```

Use a `text/csv` body in UTF-8, with optional BOM, comma separators, LF or CRLF endings, and doubled quotes inside quoted cells. The body limit is 64 KiB with at most 1,000 data rows and 64 columns. Each cell is single-line and at most 512 bytes. The header must contain `id` and `plan`. Each row needs a unique nonempty `id` and nonempty `plan` without surrounding whitespace. The server upserts by `id` (stored as `external_ref`) within the org. Each row replaces its stored name and attributes. Omit `display_name` or leave it blank for opaque mode.

Other columns are attributes with case-sensitive names and string values. Blank attribute cells are omitted. Names start with an ASCII letter or underscore, followed by up to 63 ASCII letters, digits, underscores, periods, or hyphens. The names `external_ref` and `contract_terms` are reserved. Prefix a contract term column with `term.` followed by a promise value key, such as `term.refund_window_days`. Each populated term cell contains a JSON scalar. For example, use `30` for a number, `true` for a boolean, or `"""enterprise"""` for a JSON string in CSV quoting. The stored term attribute is `contract_terms`, an object keyed by promise value key.

The import is atomic. Reuse an `Idempotency-Key` with identical CSV bytes to replay its row count. Changing the CSV under the same key returns `409`. Both write endpoints accept 1 to 128 visible ASCII characters for the key.

### Impact responses and privacy

Accept up to 100 distinct promise slugs. Scope keys match account attributes by case-sensitive equality. All keys must match and a promise with no scope covers all accounts. A scope key absent from all tenant accounts produces a warning regardless of the requested scope value. An explicit stored commitment includes the account. An explicit exclusion removes it. For an in-scope account, a stored explicit contract term takes precedence over the same CSV term key. An account contributes one conflict if at least one existing term differs from the matching promise value. A missing term contributes no conflict.

The optional JSON `POST` body has shape `{ "promiseIds": ["refund-window-annual"], "proposed": { "refund-window-annual": { "refund_window_days": 14 } } }`. Proposed keys overlay the current promise value for that request. The body is capped at 64 KiB. Each requested promise may supply up to 64 proposed keys using attribute-name syntax. String values are capped at 512 bytes.

```json
{
  "mode": "counts",
  "promises": [{
    "id": "refund-window-annual",
    "accounts": {"inScope": 412},
    "conflicting": {"count": "<5"},
    "warnings": []
  }]
}
```

Entries follow request order. An unmapped key produces a warning such as `scope key plan has no matching account attribute`. Project-scoped reports and count lookups use published promises with anchors belonging to that project.

Projects default to `projects.impact_exposure = 'link-only'`. Keep that setting for public repositories to suppress all counts, including small counts. A trusted database operator can opt a private project into `counts`. In link-only mode, the project route and finding snapshot return `{ "mode": "link-only", "url": "/v1/orgs/acme/impact?promises=refund-window-annual" }`. The URL is relative to the hosted server and requires organization-wide `impact:read`. Render just the link in public comments. A finding with zero matches has `impact: null` in link-only mode. Findings created in link-only mode have no stored counts, so switching to counts leaves their snapshots `null`. Org-wide counts are for authenticated internal use.

Machine tokens receive finding metadata and, with `impact:read`, counts or a link. The admin import returns only the number of rows processed. These endpoints expose zero account identifiers, names, individual attributes, or contract terms to any bearer, including admin tokens. Account identity views belong to the separately authenticated UI.

## Approval routing and audit (M5)

An agent or CI can request a decision when a PR intentionally conflicts with a promise. The server resolves the active promise within the requested project, captures its revision, source citation and account counts, and routes the approval to a human. Send promise fields and PR metadata in requests. Keep diffs, source files and sensitive contract text out of summaries.

### Credentials and runtime grants

Machine requests use `Authorization: Bearer dvn_…` with `approvals:request`. Human routes use an opaque session bearer `Authorization: Bearer dvs_<org-uuid>.<32-random-bytes-in-base64url>`. The API stores and compares the SHA-256 hash of the complete bearer value and checks the user's current membership and the session expiry on each call. A trusted identity service or database operator provisions sessions after identifying the user. Subject and org IDs come from an existing `memberships` row. For example, the operator can bind `org_id` and `user_id` as psql variables and run the following query to generate a one-hour session. Deliver the returned bearer through a secure channel. Set `revoked_at` to revoke it.

```sql
with credential as (
  select m.org_id, m.user_id, 'dvs_' || m.org_id || '.' ||
    rtrim(translate(encode(gen_random_bytes(32), 'base64'), '+/', '-_'), '=') as bearer
  from memberships m where m.org_id = :'org_id'::uuid and m.user_id = :'user_id'::uuid
), stored as (
  insert into approval_sessions (org_id, user_id, secret_hash, expires_at)
  select org_id, user_id, digest(convert_to(bearer, 'UTF8'), 'sha256'), now() + interval '1 hour'
  from credential returning org_id, user_id
)
select c.bearer from credential c join stored using (org_id, user_id);
```

The [current runtime grants](../../infra/scripts/runtime-grants.sql) supersede the historical subset below and enable the five-second maintenance loop. The runtime discovers pending work through a restricted function, uses tenant-scoped transactions to handle it, and releases the claim transaction before outbound webhook I/O.

```sql
grant select on approvals, approval_decisions, approval_sessions, memberships, groups, group_members,
  project_owner_routes, approval_webhook_secrets, approval_idempotency_keys, approval_webhook_jobs,
  approval_webhook_attempts, audit_events, audit_heads to divina_app;
grant select (org_id, id, attributes) on accounts to divina_app;
grant select (org_id, account_id, promise_id, kind) on promise_account_scope to divina_app;
grant select (org_id, project_id, id, pr_ref) on findings to divina_app;
grant select (org_id, finding_id, promise_id, promise_rev) on finding_matches to divina_app;
grant insert on approvals, approval_decisions, approval_idempotency_keys, approval_webhook_jobs,
  approval_webhook_attempts to divina_app;
grant insert, update, delete on project_owner_routes to divina_app;
grant insert, update on approval_webhook_secrets to divina_app;
grant update (status, outcome, decider_role, resolved_at, exception_expires_at, exception_expired_at)
  on approvals to divina_app;
grant update (response) on approval_idempotency_keys to divina_app;
grant update (state, due_at) on approval_webhook_jobs to divina_app;
grant execute on function approval_maintenance_orgs() to divina_app;
```

### HTTP endpoints

Org routes below are relative to `/v1/orgs/{org}`. Mutation routes accept `Idempotency-Key` containing up to 128 visible ASCII characters. Reusing a key for the same caller, operation and payload replays the original response. A different payload for the same key returns `409`. Poll the approval itself for current state.

| Route | Access | Request and response |
| --- | --- | --- |
| `POST /approvals` | `approvals:request` | Send `{ project, promiseId, kind, summary, prUrl, proposedChange?, findingId? }`. Returns `202`, a `Location` header and the approval status object. |
| `GET /approvals/{id}` | `approvals:request` or authorized human session | Machine response is the approval status object. Session response adds the request, source citation, count snapshot and decision notes. |
| `GET /approvals` | Admin or approver session | Returns `{ items, nextCursor }` with up to 100 human-readable approvals. Filters are `status`, `group` (UUID) and `cursor` (previous response's cursor). Approvers see their groups. Admins see the org inbox. |
| `POST /approvals/{id}/decision` or `/decisions` | Authorized human session | Send `{ decision, note, source?, expiresAt? }`. Returns the approval status object. |
| `POST /approvals/{id}/withdraw` | Original token with `approvals:request` | Send an empty body or `{}`. Returns the approval status object. A repeat withdrawal returns the withdrawn state. |
| `GET /projects/{project}/approval-routing` | Admin session | Returns `{ items }` with the project's owner mappings. |
| `PUT /projects/{project}/approval-routing` | Admin session | Send `{ owner, groupId?, requiredDecisions?, webhookUrl? }` to replace one mapping. Returns the mapping. |
| `DELETE /projects/{project}/approval-routing` | Admin session | Send `{ owner }` to remove one mapping. Returns `{ owner }`. |
| `PUT /projects/{project}/approval-routing/webhook-secret` | Admin session | Send `{ secret }` with 32 random bytes encoded as unpadded base64url. Returns `{ configured: true }`. Configure the secret before adding a webhook URL. |
| `GET /audit` | Admin session | Streams the org's audit events in sequence order. `format=ndjson` is the default. `format=csv` is also available. |
| `GET /audit/verify` | Admin session | Returns `{ valid }` for the org's chain and its stored tail checkpoint. |

`project` can be omitted when the caller's token has exactly one project. Use the promise's slug for `promiseId`. Use `kind: "promise_change"` (the default) to propose business fields or `kind: "exception"` to request a temporary waiver. A `proposedChange` can specify `promise`, `value`, `scope`, `severity`, `enforce` or `owner`. Use `null` to clear an optional business field. Supply an HTTPS PR link with no credentials, query or fragment. If supplied, `findingId` must belong to the same project and match the promise revision and PR. A finding can store the canonical URL or, for the configured GitHub repository, `owner/repo#number`. With no repository configured, the shorthand applies to `github.com` links. The request summary is required and capped at 2,000 characters.

The approval status object has `id`, `state`, `routedRole`, `decision`, `deciderRole`, `decidedAt`, `exceptionExpiresAt` and `exceptionActive`. States are `pending`, `approved`, `rejected`, `withdrawn` and `expired`. `decision` is `approve`, `reject`, `exception` or `null`. `deciderRole` and `decidedAt` are null until a human resolves the request. The machine object omits user IDs, free-text notes and source citations.

Owner mappings use exact, case-sensitive text and a same-org group UUID. Members of the routed group with role `approver` can decide. An absent match routes to org admins. Use `owner: null` to configure the project fallback and its optional webhook. An approval keeps its selected group and vote threshold. The token's recorded human creator cannot decide a request from that token.

For all decisions, provide a note of up to 2,000 characters. Use `decision: "approve"` and supply the new source citation to create a promise revision linked to the approval. Anchors stay under the project's existing ownership. Use `decision: "reject"` to close the request immediately. Use `decision: "exception"` and a UTC `expiresAt` within the next 365 days to waive the named PR. A route can require two distinct human approvals. Both votes must agree on the outcome and any exception expiry. Review a new request if the promise revision changes before an approval or exception is granted. Pending requests expire after seven days.

### Exception flag for findings

Query the flag in the finding's tenant-scoped transaction. Pass the promise's internal UUID, the revision the finding matched and the same canonical HTTPS PR URL. Canonicalization uses the URL's serialized form and strips a trailing slash. An exception applies only to that project, promise revision and PR. The query checks the database clock, so the flag clears at the deadline even between background sweeps.

```sql
select approval_exception_active($1, $2, $3, $4, $5) as "exceptionActive";
-- $1 org UUID, $2 project UUID, $3 promise UUID, $4 revision, $5 PR URL
```

### Delivery and verification

When a route has a webhook, the server queues `requested` and `decided` events. A pending request triggers one reminder after a day and one escalation to the fallback webhook after two days, where those destinations are configured. Payloads contain the approval ID, promise slug, one-line summary, PR link when available, exposure-filtered impact counts and decision path. Treat the summary as untrusted text. The webhook uses HTTPS with a validated, pinned DNS address. Redirect responses terminate the delivery. The server retries transport errors, HTTP 429 and 5xx after five and ten seconds, and records each attempt. A removed route or reassigned group cancels delivery to that route.

`X-Divina-Signature` uses `t=<unix-seconds>,v1=<hex>`. The hex value is HMAC-SHA256 over `t.deliveryId.body`, using the exact body bytes and the ID from `X-Divina-Delivery`. See [Hardening](#hardening) for receiver verification and deduplication. Automated tests cover signing and delivery with controlled transports.

Audit events are appended transactionally for approval lifecycle changes, votes, routing, delivery attempts, and token and promise writes. Each export row includes `hash` and `prevHash` as hex strings plus the exact `canonical` JSON string used to hash the row. Compute SHA-256 over the previous hash's decoded bytes (empty for the first event), followed by UTF-8 bytes of `canonical`. Sequence numbers are global and may have gaps. The server also compares the final row to the head stored in Postgres to detect a missing tail. The database blocks update, delete and truncate for the runtime role.

### External audit checkpoints

Run the optional checkpoint command from an operator-controlled job independent of the database owner. Set `DATABASE_URL` to a connection with `SELECT` on `audit_events` and `audit_heads` under the audit tenant policy. The packaged runtime role already has these reads. Set `DIVINA_AUDIT_CHECKPOINT_KEY` to a separate 32-byte key in unpadded base64url from your secret manager. Keep the key out of Postgres, its backups, and the HTTP server's environment. From a built checkout, supply the organization's UUID from trusted deployment configuration.

```sh
node apps/server/dist/audit-checkpoint.js create "$ORG_UUID" --file "$CHECKPOINT_PATH"
node apps/server/dist/audit-checkpoint.js verify "$ORG_UUID" "$CHECKPOINT_PATH"
node apps/server/dist/audit-checkpoint.js create "$ORG_UUID" --previous "$CHECKPOINT_PATH" --file "$NEXT_CHECKPOINT_PATH"
```

`create` recomputes the chain and signs its current head with HMAC-SHA256 over the format version, org UUID, sequence and hash. Omit `--file` to send one JSON record to stdout for an external collector. The file option creates a new mode-0600 file and refuses to overwrite one. Store checkpoints off-host with retention and access controls that exclude the database owner. Use a separate key per deployment and retain earlier keys securely for verification after rotation.

`verify` authenticates the checkpoint, checks that the signed event still occurs at its recorded sequence, and recomputes the current chain in a consistent database snapshot. It exits nonzero on failure and permits valid appends after the saved event. For each subsequent capture with the same key, pass the latest independently retained checkpoint using `--previous` so the command verifies the saved prefix in the same snapshot it signs. A checkpoint protects the prefix through its recorded sequence. Edits after that sequence can escape detection until a later trusted checkpoint covers them. The HTTP verification route checks the in-database chain only.

## Document import (M4)

Turns a source document (terms, contract, policy) into **candidate** promises that a person confirms one by one. Models run only here, through `@getdivina/importers`, and never see code, diffs or account data. A candidate is never served by `GET /promises`, `GET /promises/{id}` or `GET /export`; only a confirmed candidate becomes a promise.

```
POST sources -> POST sources/{id}/extract -> (background job) -> candidates: proposed
   -> PATCH candidates/{id} (optional edits) -> POST confirm  => promise, origin "import", no enforce, no anchors
                                              -> POST reject   => remembered, not proposed again
```

### Endpoints

All under `/v1/orgs/{org}/projects/{project}`. They need a [human session](#human-sessions) with the `admin` or `editor` role: source text and quotes can be contract content, so every API token gets `403 human_required`, including one with `admin` and `promises:write`, and viewer or approver sessions get `403 insufficient_role`. Candidate decisions are attributed to `user:<id>` in the audit log. Errors are `application/problem+json` with a stable `code`. Mutating routes accept `Idempotency-Key`. Changing an existing visibility setting requires an administrator session.

| Route | Behavior |
| --- | --- |
| `POST /sources` | Register a document. Body: `{ title, kind, sensitivity?, visibility?, text }` **or** `{ title, kind, sensitivity: "public", visibility?, url }`. `kind`: `terms contract compliance policy support call other`. `sensitivity`: `public internal restricted` (default `internal`). `201` new; `200` with `change: "unchanged"` for identical text or `change: "updated"` (new `version`, `previousSha256`) when the same `title` is registered with different text. Re-registering with another `kind`, `sensitivity` or explicit `visibility` is `409 source_metadata_mismatch`. Text is stored with its SHA-256. |
| `GET /sources`, `GET /sources/{id}` | Metadata and the latest import (never the text). Up to 200. |
| `POST /sources/{id}/extract` | Queues a durable extraction job, `202` with `import` (including its `job`) and a `Location`. If the newest import already covers this exact text it is returned (`reused: true`, no model call). A changed document needs a new call. |
| `GET /imports/{id}` | `status` (`queued running ready failed`), `stats` (`chunks candidates unconverted skippedKnown rejected droppedFields`), `errorCode`, `sourceChangedSince`, and `job` (below). |
| `GET /sources/{id}/candidates?state=&limit=` | `state`: `proposed` (default), `confirmed`, `rejected`, `superseded`, `all`. Each item has the proposed fields, exact `quote`, `quoteLocation {start,end,locator}`, `confidence` (the model's own number, not calibrated), `rationale`, `adjustments`, and who resolved it. `unconverted` lists clauses that look like commitments but were not structured, so omissions are visible. |
| `PATCH /candidates/{id}` | Edit `id promise severity owner value scope` of a `proposed` candidate (`null` removes an optional field). `enforce` and `anchors` are rejected. |
| `POST /candidates/{id}/confirm` | Optionally with the same edit fields. Publishes through the same `writePromise` path as `POST /promises`, with `origin: "import"`, links `promise_sources` to the quote, and stores `token:<id>` as `resolved_by_actor`. `201`; confirming again returns `200 replay: true` and writes nothing. Id collision is `409 promise_exists`; fix with an edited `id`. |
| `POST /candidates/{id}/reject` | Body `{ reason }`. The clause is remembered: re-importing the document does not propose it again. |

**Imported promises are not enforced.** Confirming sets no `enforce` and no anchors, so the promise is listed (`severity` as reviewed) but nothing blocks on it until matching anchors exist and a person sets `enforce: true` on a `block` promise. Importers never set either.

### Source visibility

Source metadata includes a `visibility` object. The server checks visibility in addition to tenant, project, scope and approval-routing permissions.

| Setting | Audience |
| --- | --- |
| `{"mode":"org-wide"}` | The existing audience under each route's permissions. This is the default for new and migrated sources. |
| `{"mode":"project-only"}` | Reads in the source's own project context. Org-wide impact and audit exports have no project context. |
| `{"mode":"restricted","roles":["admin"],"groupIds":[…],"tokenIds":[…]}` | Human sessions with a listed org membership role or current group membership, and API tokens explicitly listed by UUID. Supply at least one audience. Roles are `admin`, `editor`, `approver` and `viewer`. Group and token IDs must belong to the same org. |

Set visibility on creation or send `PATCH /sources/{id}/visibility` with `{"visibility":{…}}` using an organization administrator's human session. The patch returns `{ id, visibility }` and records the change in the audit chain. An API token with `admin` still needs an explicit token grant to review restricted sources. For example, include the reviewing token's UUID in `tokenIds` to extract and confirm candidates. Document `sensitivity` separately controls URL fetch and model extraction rules.

The server checks all linked sources across a promise's revision history and any sourced account scope. Catalogue filters, JSON and Markdown exports, and sync baselines use the reader's visible records. Sync rejects a historical base that includes an inaccessible record. A finding is visible only if every match is visible, since its verdict, excerpts and impact snapshot can refer to any match. Approval details and exceptions also check linked findings. An authenticated caller who lacks visibility gets the same direct-read response as for a missing resource. Cached mutation responses are checked again before replay.

Webhook jobs are rechecked when claimed for each attempt. Destinations have no source audience, so the server cancels jobs derived from any project-only or restricted source. Audit exports omit inaccessible events in both formats. Exported events retain their original hashes, so the export can contain gaps while `GET /audit/verify` still verifies the full stored chain. Visibility changes apply to subsequent reads and delivery claims. Copies already exported or delivered remain with their recipients.

### Flags, configuration and limits

| Setting | Default | Meaning |
| --- | --- | --- |
| `DIVINA_EXTRACTION` | `off` | The feature flag. Anything but `on` answers extraction with `503 extraction_unavailable` (sources can still be registered). |
| `DIVINA_EXTRACTION_AGENT` | `auto` | Which model runs extraction: `claude` or `codex` (the signed-in agent CLI on `PATH`, no API key needed), or `auto` (`ANTHROPIC_API_KEY` if set, else the first of `claude`/`codex` found on `PATH`). An explicit agent wins over an API key. The no-API-key setup is `DIVINA_EXTRACTION=on DIVINA_EXTRACTION_AGENT=claude`. |
| `ANTHROPIC_API_KEY` | unset | With the flag on and `DIVINA_EXTRACTION_AGENT` unset or `auto`, the default client is `AnthropicModelClient` (model from `DIVINA_IMPORT_MODEL`). With no key and no agent CLI: `503 extraction_unavailable`. A different `ModelClient` can be passed to `buildServer(pool, { imports: { modelClient } })`. |
| `DIVINA_EXTRACTION_ALLOW_RESTRICTED` | off | Set `on` to flag the default client `allowRestricted`. Otherwise a `restricted` source is refused with `403 restricted_not_allowed` before any model call. |
| `DIVINA_SOURCE_MAX_BYTES` | 1 MiB | Largest uploaded or fetched text (`413 source_too_large`); the JSON body limit for this route is this plus 64 KiB. |
| `DIVINA_EXTRACT_MAX_CHARS` | 200000 | Largest source sent to a model (`413 source_too_large_for_extraction`). |
| `DIVINA_EXTRACT_PER_HOUR` | 20 | Extractions an org may start per rolling hour (`429 extraction_rate_limited`, with `Retry-After`). |
| `DIVINA_EXTRACT_ACTIVE_PER_ORG` | 2 | Queued plus running jobs per org (`429 extraction_busy`). |
| `DIVINA_EXTRACT_CONCURRENCY` | 2 | Jobs one worker runs at once. |
| `DIVINA_EXTRACT_WORKER` | on | Set `off` to stop this API process from running a worker (run `pnpm --filter @getdivina/server start:worker` elsewhere). |
| `DIVINA_EXTRACT_MAX_ATTEMPTS` | 5 | Attempts per job, first included (1 to 20), then the job is dead-lettered. |
| `DIVINA_EXTRACT_RETRY_BASE_MS`, `DIVINA_EXTRACT_RETRY_MAX_MS` | 30000, 900000 | Backoff: the delay doubles from the base up to the maximum, with up to 20% shaved off. |
| `DIVINA_EXTRACT_LEASE_MS` | 60000 | A running job's lease. The worker renews it every third of this; a worker that stops renewing loses the job. |
| `DIVINA_EXTRACT_POLL_MS` | 2000 | How often a worker looks for due jobs (an enqueue also wakes the local worker at once). |
| `DIVINA_EXTRACT_SHUTDOWN_MS` | 10000 | On shutdown, how long running jobs may finish before their leases are released. |

**Agent CLI extraction.** With `DIVINA_EXTRACTION_AGENT=claude|codex` the server spawns that CLI per request (no shell, prompt on stdin, 180 s timeout, output capped). Document text is sent to whichever provider the CLI is signed in to (Anthropic for `claude`, OpenAI for `codex`). `claude` runs with all tools disabled (`--tools ""`) and no saved session; `codex` runs with `--sandbox read-only` in an empty temporary directory that is deleted afterwards, so document text cannot trigger file or shell access. The CLI must be installed and logged in as the user that runs the server (and the worker). `DIVINA_EXTRACTION` stays off by default; it is never enabled implicitly.


The request cost of a model call is the caller's org; there is no spend cap beyond these counts.

### URL fetch is SSRF-safe

Only `public` sources can be fetched by URL (internal and restricted text is uploaded). `src/fetch-source.ts`: `https` only, default port only, no credentials in the URL; every address the host resolves to must be public (loopback, private, link-local including `169.254.169.254`, CGNAT, multicast, reserved, IPv4-mapped IPv6 are refused); the connection is pinned to the checked address, so DNS cannot change between check and connect; redirects are followed manually (at most 3) and every hop is re-checked; 10 s total timeout; response capped at the source size limit; only `text/plain`, `text/markdown` and `text/html` (converted to plain text with a small built-in converter, not a renderer) with identity encoding and valid UTF-8; the request carries a fixed set of headers, never cookies or authorization. Failures: `400 url_blocked|url_scheme|url_credentials|url_port|url_invalid`, `422 fetch_*`. Not covered: a public site that serves different text to the server than to a browser, and PDF/DOCX (not supported yet).

### The durable job queue

Extraction is a Postgres-backed queue, so a restart or a crash does not lose work. Migration `0094_extraction_jobs.sql` adds `extraction_jobs`: one row per `imports` row, inserted **in the same transaction** as the import, so an accepted request always has a queue entry. The `imports` row stays the API-facing record; the job row holds the queue mechanics. Both carry the same tenant row-level security as the rest of the schema.

| Mechanism | Behavior |
| --- | --- |
| Claim | A worker claims one due job with `FOR UPDATE SKIP LOCKED`, sets `running`, adds one to `attempts` and takes a lease: a random `lease_token` and an expiry. Any number of workers in any number of processes may share the table; none can claim the same job at once. |
| Cross-org discovery | The runtime role cannot see across tenants, so workers call the owner-run `extraction_job_orgs()` (returns org ids only, `EXECUTE` granted to the runtime role, like `approval_maintenance_orgs()`), then claim in a transaction scoped to that org. A worker only claims jobs whose `extractor` is its own `model:<id>`, and restricted sources only if its client is `allowRestricted`. |
| Heartbeat | The owner extends an active lease every `lease/3`. Once the lease expires, a later heartbeat cannot renew it and another worker can reclaim the job. |
| Fencing | The result transaction locks the job row and checks the lease token and expiry. A worker that lost its lease cannot commit results. Results (candidates, unconverted clauses, stats, `succeeded`) commit atomically, so a re-run never leaves partial rows. A reclaimed job is also idempotent at the data level: clauses already proposed, confirmed or rejected are skipped (`skippedKnown`). |
| Retry | A transient failure sets the job back to `queued` with `run_after = now + backoff` and records `lastErrorCode`. The import stays `queued`, not `failed`, while retries remain. |
| Permanent failure | A restricted-document refusal, a model refusal (`model_refused`) or a source that changed (`source_changed`) is not retried: job `failed`, import `failed`. |
| Dead letter | When attempts are used up the job becomes `dead` and the import `failed` with the last code. A lease that lapses with no attempts left is dead-lettered as `interrupted` by the next claim, so a job that crashes its worker cannot loop. A dead job is never claimed again; `POST /extract` on the source starts a new import and job. |
| Graceful shutdown | Closing the server (or `SIGTERM` to the worker) stops claiming, lets running jobs finish for `DIVINA_EXTRACT_SHUTDOWN_MS`, then releases the leases it still holds: the job returns to `queued`, the attempt is refunded, and another worker can take it immediately. A late result from the released call is fenced out. |

`GET /imports/{id}` (and the `POST /extract` response) add a `job` object: `state` (`queued running succeeded failed dead`), `attempts`, `maxAttempts`, `nextAttemptAt` (set while a failed job waits out its backoff), `lastErrorCode` and `heartbeatAt` (while running). `import.status` stays `queued`, `running`, `ready` or `failed`. The per-org counts above apply to the queue as they did before.

The API process runs a worker by default when `DIVINA_EXTRACTION=on` and a model client exists. To scale or isolate extraction, set `DIVINA_EXTRACT_WORKER=off` on the API and run `pnpm --filter @getdivina/server build && pnpm --filter @getdivina/server start:worker` (`node dist/worker.js`) with `DATABASE_URL` (the runtime role), `DIVINA_EXTRACTION=on` and `ANTHROPIC_API_KEY` or `DIVINA_EXTRACTION_AGENT`. Stop the old API before running migration `0094` so that its in-process runner cannot update imports while they are being re-queued. The migration re-queues queued or running model imports linked to a source. Apply [the runtime grants](../../infra/scripts/runtime-grants.sql) after migrating. Keep a compatible worker running until its queue drains before changing the model ID or restricted-document policy.

Failures record only a stable `errorCode`; provider error text and document text are never stored or logged (logs carry job ids, attempt numbers and codes). If the source text changes while a job runs, the job fails with `source_changed` rather than storing offsets for old text. Retried calls to a provider are paid for each time; the attempt cap bounds the cost of a poison document.

Tests ([`extraction-worker.test.ts`](test/extraction-worker.test.ts)) use a fake provider and real PostgreSQL: a worker killed mid-job and a successor finishing it once, a stale worker's late result discarded, heartbeat, retry then success, dead letter, permanent failure, a poison job, 16 jobs across 3 concurrent workers each run exactly once, graceful shutdown releasing leases, provider and restricted-source filtering, and tenant isolation. Not verified: behavior under a real model's latency, several OS processes (the concurrency tests share one process and one pool), and a Postgres failover mid-claim.

### Review semantics worth knowing

Re-import: a clause already proposed, confirmed or rejected for the same source is not proposed again (`skippedKnown`); a still-`proposed` candidate whose quote has left the document becomes `superseded`. Matching is by exact quote text, so a reworded clause is a new candidate. "Update this existing promise?" matching against active promises is not built.

### Audit

Every resolution records the actor (`token:<id>`) and time on the candidate (`resolved_by_actor`, `resolved_at`, `edited_by`), and the promise revision's `created_by` carries the same actor, exactly as `POST /promises` does. Creating the promise on confirm writes `promise.created`, `promise.revised` and `anchors.revised` events to the hash-chained `audit_events` through the database triggers from `0030_approval_audit.sql`, attributed to the same `token:<id>`. Candidate edits, confirmations and rejections also append audit events with the authenticated token as the actor.

### Not done

Approver role for confirming `block` promises (no roles on tokens yet), encrypted storage of restricted text (stored as plain text in Postgres, rely on disk/database encryption), PDF/DOCX parsing, the review UI, support-ticket importer, extraction-quality numbers from a real model (the existing harness has been run with recorded model responses). The worker has not run against a real provider.

### Database grants for the runtime role

The [current runtime grants](../../infra/scripts/runtime-grants.sql) supersede this historical import subset:

```sql
grant select, insert on source_documents, imports, import_candidates, import_unconverted to divina_app;
grant insert on promise_sources to divina_app;
grant update (body, sha256, uri, version, updated_at) on source_documents to divina_app;
grant update (status, stats, error_code, finished_at) on imports to divina_app;
grant update (state, proposed, edited_by, resolved_by_actor, resolved_at, resulting_promise_id, reject_reason)
  on import_candidates to divina_app;
```

Migration `0040_import_pipeline.sql` extends `source_documents`, `imports` and `import_candidates` and adds `import_unconverted`, all with the tenant RLS policy. Migration `0094_extraction_jobs.sql` adds `extraction_jobs` and `extraction_job_orgs()` (see [the job queue](#the-durable-job-queue)).

## GitHub Actions OIDC

Configure `DIVINA_GITHUB_OIDC_AUDIENCE` and `DIVINA_GITHUB_OIDC_MAPPINGS` to enable `POST /v1/orgs/{org}/projects/{project}/auth/github-oidc`. The exchange verifies the GitHub JWT against cached issuer keys and checks the repository, ref, workflow, event and project mapping. It creates a five-minute project token with the mapped CI scopes. Deployments with both settings unset leave the route disabled. [Operator setup and protocol](../../docs/hosted/github-oidc.md)

## Token management

Used by the web app's Settings > Tokens screen. Routes are under `/v1/orgs/{org}/tokens` and require a [human session](#human-sessions) with the `admin` role, as design section 1.4 says ("session, admin"). An API token, even one with `admin`, gets `403 human_required`. The org comes from the session; the slug in the path must match it. Responses are `Cache-Control: no-store`.

| Route | Behavior |
| --- | --- |
| `GET /v1/orgs/{org}/tokens` | `{ items }`, newest first (at most 500): `id`, `name`, `kind`, `prefix`, `scopes`, `projects` (slugs, or `null` for every project), `createdAt`, `expiresAt`, `lastUsedAt`, `revokedAt`, `status` (`active`, `expired`, `revoked`). Never the secret or the hash. |
| `POST /v1/orgs/{org}/tokens` | Body `{ name, kind: agent\|ci\|service, scopes, project?, expiresInDays? }` (default 30, 1 to 365; tokens always expire). Returns `201 { token, item }`. **`token` is the secret and appears only in this response.** Only the SHA-256 hash is stored, as for bootstrap tokens. Accepts `Idempotency-Key`: replaying a key answers `409 already_created` and never the secret; the same key with a different body answers `422`. |
| `DELETE /v1/orgs/{org}/tokens/{id}` | Revokes the token (idempotent) and returns `{ item }`. Revoking a token also ends any session that was signed in with it. |

Rules:

- **Who may mint.** Only an administrator's session. It can grant any scope and any project (or none), so the administrator role is the trust boundary. Tokens can no longer mint tokens, which also removes the old scope-escalation path.
- **Audit.** Creation and revocation log the event and the `user:<id>` actor and append hash-chained `audit_events` with actor kind `user`. `created_by_token` and `revoked_by_token` (migration `0050`) are null for tokens managed by a person.
- **`lastUsedAt`** can be `null` before first use. Successful requests update it at most once per five minutes when the runtime has the current grants.
- Migration `0051` adds `token_idempotency` with the same RLS policy as the other tenant tables.

The [current runtime grants](../../infra/scripts/runtime-grants.sql) supersede this historical token subset:

```sql
grant select, insert on token_idempotency to divina_app;
grant insert on api_tokens to divina_app;
grant update (revoked_at, revoked_by_token) on api_tokens to divina_app;
```

## Human sessions

F-05: operator writes belong to people, not API tokens. A human session is a row in `approval_sessions` (`dvs_<org-uuid>.<secret>` bearer, only the SHA-256 stored) joined to the person's `memberships` role. The role comes from the membership at each request, so demoting a member takes effect immediately.

| Route | Credential | Behavior |
| --- | --- | --- |
| `POST /v1/orgs/{org}/auth/token-signin` | Interim: an organization-wide API token with `admin` | `201 { session, id, expiresAt, user: { id, role }, source }`. `session` is shown once. Lifetime 8 hours by default, never past the token's own expiry. The token is verified, then exchanged: it is not stored in the session. Project-restricted, expired and revoked tokens, and tokens without `admin`, are refused (`403`/`401`). |
| `GET /v1/orgs/{org}/auth/session` | Session | The current session: `id`, `userId`, `role`, `source`, `createdAt`, `rotatedAt`, `expiresAt`. |
| `POST /v1/orgs/{org}/auth/session/rotate` | Session | Replaces the secret in place and returns the new one. The old secret stops working at once. The expiry does not move, so rotation cannot extend a session. |
| `POST /v1/orgs/{org}/auth/logout` | Session | Revokes the session. |
| `GET /v1/orgs/{org}/sessions` | Session, `admin` | Active sessions in the org (no secrets). |
| `DELETE /v1/orgs/{org}/sessions/{id}` | Session, `admin` | Revokes a session (`404` if it is not active). |

What needs a session (and refuses every token with `403 human_required`):

| Operator write | Role |
| --- | --- |
| `POST` and `PUT /promises` | `admin`, `editor` |
| Sources, extraction, candidate edit, confirm and reject | `admin`, `editor` |
| `PUT /promises/{id}/anchors` | `admin`, `editor` (a `sync:write` token also works: machine path) |
| `POST /accounts/import` | `admin` |
| Token management and session listing and revocation | `admin` |
| Approval decisions, routing, audit export | as before: approver or admin, admin |

A role that is not allowed gets `403 insufficient_role` (or `admin_required` on the older admin-only routes). A session may read promises and findings (`promises:read` and `findings:read` routes, for the web catalogue and findings views) and may request an exception with `POST /approvals` (`admin`, `editor` or `approver`; the requester is recorded as `user:<id>` and cannot decide it), but never satisfies any other machine scope: finding writes, sync import and impact answer a session with `403 token_required`. Machine routes keep working with tokens exactly as before.

Sessions end by expiry, logout, revocation, or because the token that created them was revoked or expired. Issuing, rotating and revoking write `session.issued`, `session.rotated` and `session.revoked` to the hash-chained audit log. The runtime database role cannot create users, memberships or sessions directly: sign-in goes through the owner-run function `issue_token_session`, which re-checks the token, and the runtime may only rotate a secret and set `revoked_at`.

Sign-in has its own rate limiter, counted per attempt, successful or not: 10 per five minutes per remote address and 60 per five minutes per organization slug (`DIVINA_SIGNIN_PER_ADDRESS`, `DIVINA_SIGNIN_PER_ORG`). When the web app calls the API, the address is the web host's unless it forwards `X-Forwarded-For` and `DIVINA_TRUST_PROXY` names it, so raise the per-address limit or set the proxy trust for that deployment. `DIVINA_SESSION_TTL_SECONDS` (60 to 86400) sets the lifetime.

### Identity providers

`src/identity.ts` defines `IdentityProvider`: it turns what the user presents into a `VerifiedIdentity` (org, subject, role, source). Token sign-in is the only provider implemented. Provider settings for OIDC are read from env and validated at start-up, with no provider named in code: `DIVINA_OIDC_ISSUER` (https), `DIVINA_OIDC_CLIENT_ID`, `DIVINA_OIDC_REDIRECT_URI`, `DIVINA_OIDC_SCOPES` (default `openid email profile`) and `DIVINA_OIDC_ROLE_CLAIM` (default `divina_role`). **The authorization-code flow, token validation and user provisioning are not implemented**, so setting them does not enable SSO. Set `DIVINA_TOKEN_SIGNIN=false` to turn the interim token sign-in off once a provider exists.

## Connectors

A connector links one project to an external system (Confluence, Freshdesk, Google Drive, HubSpot, Intercom, Notion, Salesforce, SharePoint, Stripe, Zendesk). Every route is under `/v1/orgs/{org}/projects/{project}/connectors`, requires a bearer token with the `admin` scope on that project (`403` otherwise), and answers `Cache-Control: no-store`. [Connector contract](src/connectors/types.ts)

| Route | Behavior |
| --- | --- |
| `GET …/connectors/connector-types` | `{ items: [{ id, kind, displayName }] }` from the static registry. |
| `POST …/connectors` | Body `{ type, name, config, credentials: { token, extra? } }`. `type` must be registered, `config` goes through the connector's `validateConfig` (`400` with its message), `name` is 1 to 80 characters and unique per project (`409 connector_name_conflict`). Returns `201` with the connector. Accepts `Idempotency-Key` (same key and body replays the response, a different body answers `409 idempotency_conflict`). |
| `GET …/connectors`, `GET …/connectors/{id}` | `id`, `type`, `kind`, `name`, `config`, `enabled`, `lastSyncAt`, `lastStatus`, `lastErrorCode`, `createdAt`. Never a credential or the sealed bytes. |
| `PATCH …/connectors/{id}` | Partial update of `name`, `config` (re-validated), `enabled` and `credentials` (rotation). A config change resets incremental sync for the new scope. |
| `DELETE …/connectors/{id}` | Removes the connector, its runs and its support tickets (`204`). Previously imported sources and accounts are retained. |
| `POST …/connectors/{id}/check` | Opens the credentials and calls the connector's `check()` with a 15 second timeout. Returns `200 { ok: true }` or `200 { ok: false, code }` where `code` is a connector error code (`auth_failed`, `rate_limited`, `upstream_error`, `not_found`, `invalid_response`, `aborted`) or `invalid_config`. Upstream bodies and credentials are never echoed. Limited to 20 checks per token per minute (`429`). |
| `POST …/connectors/{id}/sync` | Starts a background sync and returns `202 { "run": { "id": "<uuid>", "status": "running", "startedAt": "<ISO 8601>" } }`. Returns `409 connector_disabled` if the connector is disabled or `200 { "skipped": "already_running" }` if another run holds the lock. Poll the runs endpoint for the outcome. |
| `GET …/connectors/{id}/runs` | Run history, newest first: `id`, `startedAt`, `finishedAt`, `status`, `itemsSeen`, `itemsNew`, `errorCode`. Query `limit` (1 to 200, default 50) and `cursor` (the `nextCursor` of the previous page). |

The hash-chained audit log records connector changes and checks. The `connector.sync_started` and `connector.sync_finished` events contain run status and item counts.

### Sync behavior

The runner commits each page with its checkpoint. A new run resumes from the last committed cursor. Runs stop after at most 50 pages, 5,000 items, or 10 minutes. Reaching a limit is a successful partial run. When the connector reaches the end, the runner clears the cursor and records the start of the scan as `lastSyncAt` for the next incremental query. An `auth_failed` result disables the connector. Rotate the credentials and re-enable it with `PATCH`. A `rate_limited` result keeps the checkpoint for the next run.

Connector documents are restricted and versioned by connector item identity and content hash. The import uses the existing extraction settings and limits. If extraction is unavailable or refused, the source and its failed import are visible through the sources API. Request extraction from that source again when the model and limits permit. Successful extraction creates proposed candidates for human review.

Account connectors upsert the organization's directory by `external_ref`. Ticket connectors store advisory evidence in `support_tickets` with tenant RLS. They mask email addresses, phone numbers and long digit runs in subjects and bodies and limit stored bodies to 2,000 characters.

| Setting | Default | Meaning |
| --- | --- | --- |
| `DIVINA_CONNECTOR_SYNC_INTERVAL_MINUTES` | unset | Set a positive integer to enable the scheduler. Each tick considers enabled connectors that have never completed a scan or whose `lastSyncAt` is at least this many minutes old. |
| `DIVINA_CONNECTOR_SYNC_CONCURRENCY` | `2` | Maximum simultaneous scheduled runs per server process. A Postgres lock enforces one run per connector across manual triggers and scheduled runs on all processes. |

### Credential encryption

Credentials are sealed with AES-256-GCM, bound to the organization, project and connector id, and stored in `credentials_sealed`. Set `DIVINA_CONNECTOR_ENCRYPTION_KEY` to a stable 32-byte base64url key from your secret manager (same format as `DIVINA_WEBHOOK_ENCRYPTION_KEY`). Use a different key for each. Creating a connector, rotating credentials, checking and manually syncing return `503 connector_encryption_unavailable` when the key is unset. A malformed key stops the server at startup.

Key rotation caveat: there is no key identifier or re-wrapping yet. Replacing the key makes every stored credential unreadable (`check` answers `409 credentials_unreadable`) until each connector's credentials are rotated with `PATCH`. To change the key, set the new one and re-enter every connector's credentials. Keep the key out of database backups.

## Hardening

The packaged deployment and integration fixtures take their runtime grants from [infra/scripts/runtime-grants.sql](../../infra/scripts/runtime-grants.sql). Apply that file after migrations when using the `divina_app` runtime role.

The server applies per-process, one-minute limits of 900 requests per remote address and 6,000 requests per organization selector before authentication. A rejected request returns `429` with `Retry-After`. By default the address comes from the socket. Set `DIVINA_TRUST_PROXY` to a comma-separated list of trusted proxy IP addresses or CIDR ranges only when those proxies control the forwarding headers.

A direct promise revision affects every project linked to the promise. The write requires the credential to cover every linked project or be org-wide. A token can still replace anchors within its own project using the existing anchor scopes.

Runtime PostgreSQL timeouts default to 10 seconds per statement and 15 seconds idle in a transaction. Override with positive millisecond values in `DIVINA_DB_STATEMENT_TIMEOUT_MS` and `DIVINA_DB_IDLE_TRANSACTION_TIMEOUT_MS`. Webhook delivery runs outside the claim and result transactions. Approval webhooks use a 30-second claim lease so another worker can recover an interrupted attempt. Receivers should deduplicate by `x-divina-delivery`.

Promise and sync write, finding and account check, and approval idempotency keys expire after 30 days. Sync baselines expire after 90 days from their first capture. The dedicated `sync_baselines` store shares content-addressed promise entries within each project. The server writes up to 500 entries per batch and reads a baseline in one database statement. Maintenance prunes expired baselines and removes entries when no baseline references them. Enable pruning with the approval maintenance grant and `grant execute on function prune_server_replay_state() to divina_app;` as the migration owner.

Migration `0080` moves existing baselines out of the replay ledger and keeps their capture times. Follow the [maintenance-window upgrade procedure](../../infra/README.md#upgrade) and restart all API instances on the new version before reopening traffic. Older server versions can only read baselines from the ledger. The new server also reads any remaining legacy snapshots, and clients keep using the same base hashes and wire format.

Successful Markdown exports and sync imports save a baseline for later three-way sync. JSON exports and `304` responses do not create baselines. Re-export the Markdown if an older baseline has expired. Projects default to 1,000 distinct promises, including retired promises, to bound export sizes. The database operator can set `projects.promise_limit` per project. At capacity, creation returns `409 project_promise_limit` and existing promises remain editable.

Import candidate edits, confirmations, and rejections append audit events with the authenticated token ID, candidate ID, and project and import references. The events omit document text and rejection reasons.

Impact `accounts.inScope` and `conflicting.count` are either non-negative integers or threshold strings such as `"<5"`. Both counts, including zero, are suppressed below the project floor, which defaults to 5. The database operator can set `projects.impact_count_floor` per project. A floor of zero disables suppression for that project. The organization endpoint uses the highest floor of a promise's projects. Finding snapshots honor the current project floor and retain any stronger suppression already stored. `POST /impact` accepts proposed values only for keys already declared on the promise. Each token may preview each promise up to 20 times per UTC hour across server instances. Exhausting the budget returns `429` with `Retry-After`. Grant `select, insert` and `update (used)` on `impact_preview_budget` to the runtime role. Maintenance clears budget rows after one day.

Set `DIVINA_WEBHOOK_ENCRYPTION_KEY` to a stable, randomly generated 32-byte base64url key from your deployment secret manager. All API and maintenance instances must share the key. The database stores AES-256-GCM ciphertext bound to the organization and project. After migration, configure fresh signing secrets for existing webhooks through the routing endpoint. Rotate the corresponding receiver secrets too. Keep the wrapping key outside database backups and preserve it across restarts. When rotating it, re-enter each signing secret and replace historical backups that still contain cleartext keys. Without a key, configuring a secret returns `503` and webhook delivery pauses.

The timestamped signature binds each delivery ID and its payload. Receivers should parse `X-Divina-Signature: t=<unix-seconds>,v1=<hex>` and reject timestamps more than five minutes from their clock. Compute HMAC-SHA256 with the webhook signing secret over the timestamp, a period, `X-Divina-Delivery`, a period, and the exact raw body bytes. Compare signatures in constant time and deduplicate authenticated delivery IDs within the tolerance window. Deploy the receiver update before enabling the new signer.

## Repository edit approvals

`POST /v1/orgs/{org}/projects/{project}/sync/import` attaches an `approvalId` to a business-field conflict. Routed reviewers can list it at `GET /v1/orgs/{org}/approvals?status=pending&kind=repo_edit` or open `GET /v1/orgs/{org}/approvals/{approvalId}`. The human detail has `kind: "repo_edit"`, `prUrl: null`, and the proposed fields. Use `kind=all` for a combined inbox. Omitting `kind` retains the `promise_change` and `exception` response supported by existing clients. The server snapshots the current promise owner's project route and any two-person threshold. Requests expire after seven days. To replace an expired or stale request, reimport against a current export with a fresh `Idempotency-Key`. Conflicts created before migration `0070` lack a saved project and revision. Reimport those edits to create a reviewable approval.

Use a human session for `POST /v1/orgs/{org}/approvals/{approvalId}/decision`. An approval requires `{"decision":"approve","note":"Reviewed the repository edit","source":"Policy decision citation"}`. The server records the human citation with the vote and applies the proposed business fields verbatim as one `web` revision once the configured threshold is met. A proposed source replaces the current source. A later business revision makes approval return `409 approval_stale`. A rejection uses `{"decision":"reject","note":"Keep the current promise"}` and records the outcome without creating a revision. Send the same `Idempotency-Key` to replay a decision.

Approval count snapshots follow the project's current impact exposure and floor when presented to human reviewers, including administrators, and when delivered in webhooks. `impactCounts` is `null` in link-only mode. In counts mode each of `inScope`, `withContractTerms`, and `withCommitments` can be an exact count or a string such as `"<5"`. Machine approval status responses omit the snapshot.

## Active exception lookup

`GET /v1/orgs/{org}/projects/{project}/exceptions?prRef=acme%2Fweb%23123&promises=refund,retention` requires the existing project-scoped `promises:read` permission, which CI already has. Supply a case-sensitive `owner/name#number` PR reference and 1 to 100 distinct promise slugs. The server matches the project's configured HTTPS repository, or uses `github.com` when the project has no repository URL configured.

```json
{
  "items": [
    { "promiseId": "refund", "active": true, "approvalId": "a271f6af-ff6a-4e98-a753-e08db3c23a7f", "deciderRole": "approver", "expiresAt": "2026-12-04T12:00:00.000Z" },
    { "promiseId": "retention", "active": false }
  ]
}
```

Results follow request order. An active result requires the authorized human votes, an unexpired exception for that exact PR and project, and the promise's current revision. If multiple exceptions match, the response reports the one with the latest expiry. Unknown slugs and promises unavailable in the project return `active: false`. Invalid input returns `400`. Tokens lacking the scope or access to the project or organization receive `403`. Responses are `Cache-Control: no-store`.

The API sends `nosniff`, frame denial, a no-referrer policy, a restrictive content security policy, and HSTS over HTTPS. The response format header identifies the wire format. 5xx logs include request ID and status only. Grant `update (last_used_at)` on `api_tokens` to the runtime role to record successful token use at most once per five minutes and show it as `lastUsedAt` in token listings.
