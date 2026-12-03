# Divina hosted server

M1 serves published promises and their project-specific anchors over HTTP. The detector runs in the client. The server uses Fastify for routing, content parsing, body limits and JSON logging, and `pg` for explicit SQL and transaction control. Numbered SQL migrations keep ownership and row-level security visible at the database boundary.

## Run locally

Use Node 20 or later and PostgreSQL 16 or later. Run the commands from the repository root. Export the connection URLs in your shell using the names in [.env.example](.env.example).

1. Create a dedicated database and a login role named `divina_app` with no superuser, role-creation, ownership or RLS-bypass privileges. Set its password with `\password divina_app` in psql.
2. Set `DATABASE_ADMIN_URL` to an operator login with privileges to own the schema and bypass RLS. Build the workspace and apply the migrations.

   ```sh
   pnpm install --frozen-lockfile
   pnpm build
   pnpm --filter @divina/server migrate
   ```

3. Connect to the new database as the operator and grant the runtime login its M1 privileges.

   ```sql
   grant usage on schema public to divina_app;
   grant select on orgs, projects, api_tokens, promise_sources,
     promises, promise_revisions, promise_anchors, idempotency_keys to divina_app;
   grant insert on promises, promise_revisions, promise_anchors, idempotency_keys to divina_app;
   grant update (current_rev) on promises to divina_app;
   grant update (response) on idempotency_keys to divina_app;
   ```

4. Run bootstrap from the operator shell. It creates the org and project if needed and prints a new project-restricted token once. The default lifetime is 30 days. Store the output in your secret manager. Run bootstrap again with explicit read-only scopes to issue a detector token.

   ```sh
   pnpm --filter @divina/server bootstrap acme web
   pnpm --filter @divina/server bootstrap acme web promises:read 7
   ```

5. In the server process, set `DATABASE_URL` to the runtime login and start Fastify. The default bind address is `127.0.0.1:3000`. Terminate HTTPS at the reverse proxy for remote deployments.

   ```sh
   pnpm --filter @divina/server start
   curl http://127.0.0.1:3000/healthz
   ```

The runtime checks that its Postgres role is subject to RLS. Tokens carry public org and token UUID selectors and a randomly generated secret. The server initially sets the candidate tenant locally to look up the token, then verifies its SHA-256 hash with a constant-time comparison. Every resource query runs in that same transaction under the verified tenant, with the requested org and project checked against the credential. The database stores the hash and a display prefix. Each token expires and can be revoked in the database by the operator. Request logs contain generated request IDs and response statuses. Rate limits are per token per server process, at 600 requests per minute.

## API

Project routes are under `/v1/orgs/{org}/projects/{project}` and use `Authorization: Bearer <token>`.

| Route | Access | Behavior |
| --- | --- | --- |
| `GET /promises` | `promises:read` | Returns `{ items, nextCursor }` ordered by promise ID. Supports `limit` (default 100, max 500), `cursor`, `owner`, `severity` and `updated_since` (RFC 3339). |
| `GET /promises/{id}` | `promises:read` | Returns a PromiseRecord with revision metadata. |
| `GET /export` | `promises:read` | Returns `{ items }` as JSON or a PROMISES.md file with `Accept: text/markdown`. |
| `POST /promises` | `admin` and `promises:write` | Publishes a confirmed PromiseRecord, returns `201` and a Location header. Accepts `Idempotency-Key` for safe retries. |
| `PUT /promises/{id}` | `admin` and `promises:write` | Replaces the record with a new revision and returns `200`. Body and path IDs must match. |
| `GET /healthz` (server root) | Public | Checks database connectivity. |

M1's admin write is the human publication step. The detector and export read active promises with a project anchor revision. An admin may supply the project's anchors when publishing or editing before repo sync exists. The optional `anchors.confirmed` flag describes review of those anchors. An active record can also have no anchor fields.

Writes accept a JSON PromiseRecord within 64 KiB. Each record must serialize to PROMISES.md v0 and reparse without changes. For example, the current format interprets `value` strings such as `"42"` as numbers, so the API rejects those values. Collection validators cover the project's complete revision set and stay consistent across pages. Read responses support `If-None-Match`. Errors use RFC 9457 JSON with a stable `code`. Rate-limited responses include `Retry-After`.

## Test using Postgres

Build the workspace first so the test can load the compiled `@divina/spec` and `@divina/remote-store` packages. For tests, set `DATABASE_URL` to a **test operator** login that can create databases and login roles. The test suite creates a uniquely named database and role, starts the HTTP server in the test process, runs the RemoteStore conformance suite using [the example promises](../../examples/PROMISES.md), and removes the database and role afterward.

```sh
pnpm build
DATABASE_URL=postgresql://localhost/postgres pnpm --filter @divina/server test
```

Use a connection URL with a username and password if your local instance requires them. With `DATABASE_URL` unset the integration suite prints a skip message locally. CI requires the URL and uses a PostgreSQL 16 service.

## Repository sync

Run the migrations and add these grants to the M1 runtime privileges to enable sync writes.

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

`PUT /promises/{id}/anchors` accepts either `sync:write` or `promises:write`. Send `{ "anchors": { ... } }` to replace the project's anchors or `{ "anchors": null }` to clear them. Use the numeric `X-Divina-Anchor-Revision` from `GET /promises/{id}` as a quoted `If-Match` value, for example `If-Match: "1"`. The route returns `{ id, anchors, revision }` and an ETag for the returned anchor revision. A missing precondition returns `428`. A stale revision returns `412` with the current anchor ETag.

Both sync writes accept `Idempotency-Key` and use the 64 KiB request limit. JSON requests can include `repoSha` (a full Git commit SHA) and `confirmedBy` (the reported commit author). A new confirmed anchor revision records that provenance and appends an `anchors.confirmed` audit event. In the absence of an author, the authenticated token is recorded as the confirmer. Confirmation records what the repo reported.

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

Use the same M1 runtime role. After migration, grant the additional privileges below. The migration owner needs to be able to discover maintenance work across orgs. The runtime performs each expiry and delivery attempt in a separate tenant-scoped transaction. Granting execution of the discovery function enables the five-second background maintenance loop. Keep these credentials and the database role restricted to trusted server processes.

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

When a route has a webhook, the server queues `requested` and `decided` events. A pending request triggers one reminder after a day and one escalation to the fallback webhook after two days, where those destinations are configured. Payloads contain the approval ID, promise slug, one-line agent summary, PR link, impact counts and decision path. Treat the summary as untrusted text. The webhook uses HTTPS with a validated, pinned DNS address. Redirect responses terminate the delivery. The server retries transport errors, HTTP 429 and 5xx after five and ten seconds, and records each attempt. A removed route or reassigned group cancels delivery to that route. Receivers can deduplicate at-least-once deliveries using `X-Divina-Delivery`.

Verify `X-Divina-Signature` by computing HMAC-SHA256 over the exact received body bytes using the decoded 32-byte project secret, then comparing with the hex digest after the `sha256=` prefix. Secret rotation affects later delivery attempts.

Audit events are appended transactionally for approval lifecycle changes, votes, routing, delivery attempts, and token and promise writes. Each export row includes `hash` and `prevHash` as hex strings plus the exact `canonical` JSON string used to hash the row. Compute SHA-256 over the previous hash's decoded bytes (empty for the first event), followed by UTF-8 bytes of `canonical`. Sequence numbers are global and may have gaps. The server also compares the final row to the independently stored org checkpoint to detect a missing tail. Update, delete and truncate are blocked at the database boundary.
