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

## Findings and account impact

| Route | Required bearer access | Response |
| --- | --- | --- |
| `POST /v1/orgs/{org}/projects/{project}/findings` | `findings:write` for the project | `201`, a finding, and its `Location`. |
| `GET /v1/orgs/{org}/projects/{project}/findings` | `findings:read` for the project | `{ items, nextCursor }` ordered newest first. Use the opaque `cursor` from `nextCursor`, which is `null` on the last page. Filters are `repo`, `pr_ref`, `ref`, `severity`, and `promise`. The default `limit` is 100 and the maximum is 500. |
| `GET /v1/orgs/{org}/projects/{project}/findings/{id}` | `findings:read` for the project | The finding with that UUID. |
| `POST /v1/orgs/{org}/accounts/import` | Organization-wide `admin` | `200` and `{ "imported": 4 }` for a four-row CSV. |
| `GET /v1/orgs/{org}/projects/{project}/impact?promises=a,b,c` | `impact:read` for the project | Counts for current project promises when enabled, or a link-only response. Use this route for repository integrations. |
| `GET /v1/orgs/{org}/impact?promises=a,b,c` | Organization-wide `impact:read` | Counts for current org promises. |
| `POST /v1/orgs/{org}/impact` | Organization-wide `impact:read` | The same counts with an optional hypothetical override. |

An organization-wide token has no project restriction. Bootstrap issues project-restricted tokens. Operators can issue organization-wide tokens using `issueToken(pool, orgId, null, scopes)` from the server bootstrap module.

Apply migration 0020 and extend the runtime role's grants.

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
    "reasons": [{"kind": "file", "path": "src/refunds.ts", "anchor": "**/refunds.ts", "excerpt": "[redacted]"}]
  }]
}
```

Send `repo` as `owner/name` and at least one of `prRef`, `ref`, or `headSha`. Use `action`, `agent`, or `cli` for `via` and `ok`, `info`, `review`, or `block` for the reported `severity`. The server derives `reportedBy` from the authenticated bearer as `token:<uuid>`. A finding records a client outcome. It has no effect on merge enforcement.

Finding requests use JSON and are capped at 64 KiB. Each request supports up to 100 distinct project promise IDs and up to 20 reasons per match. Reason kinds are `file`, `symbol`, `key`, and `literal`. To omit paths and anchors, send an empty `reasons` array. Text fields are single-line UTF-8. The limits are 256 bytes for `repo`, `ref`, and `anchor`, 280 for `prRef`, 512 for `path`, 120 for the optional `excerpt`, and 2,048 for the optional `verdict`. A commit SHA is 40 or 64 hexadecimal characters.

Send only detector metadata. If you include an excerpt, redact source content on the client and truncate the remaining line to 120 bytes. Describe verdicts in business terms. The server rejects unknown fields at every nesting level, including `diff`, `patch`, and `files`, and rejects oversized text. Clients must display verdicts and reason text as plain text and escape them for the destination. They are untrusted strings carried in JSON.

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
    "conflicting": {"count": 3},
    "warnings": []
  }]
}
```

Entries follow request order. An unmapped key produces a warning such as `scope key plan has no matching account attribute`. Project-scoped reports and count lookups use published promises with anchors belonging to that project.

Projects default to `projects.impact_exposure = 'link-only'`. Keep that setting for public repositories to suppress all counts, including small counts. A trusted database operator can opt a private project into `counts`. In link-only mode, the project route and finding snapshot return `{ "mode": "link-only", "url": "/v1/orgs/acme/impact?promises=refund-window-annual" }`. The URL is relative to the hosted server and requires organization-wide `impact:read`. Render just the link in public comments. A finding with zero matches has `impact: null` in link-only mode. Findings created in link-only mode have no stored counts, so switching to counts leaves their snapshots `null`. Org-wide counts are for authenticated internal use.

Machine tokens receive finding metadata and, with `impact:read`, counts or a link. The admin import returns only the number of rows processed. These endpoints expose zero account identifiers, names, individual attributes, or contract terms to any bearer, including admin tokens. Account identity views belong to the separately authenticated UI.
