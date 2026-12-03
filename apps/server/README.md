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

## Document import (M4)

Turns a source document (terms, contract, policy) into **candidate** promises that a person confirms one by one. Models run only here, through `@divina/importers`, and never see code, diffs or account data. A candidate is never served by `GET /promises`, `GET /promises/{id}` or `GET /export`; only a confirmed candidate becomes a promise.

```
POST sources -> POST sources/{id}/extract -> (background job) -> candidates: proposed
   -> PATCH candidates/{id} (optional edits) -> POST confirm  => promise, origin "import", no enforce, no anchors
                                              -> POST reject   => remembered, not proposed again
```

### Endpoints

All under `/v1/orgs/{org}/projects/{project}`. They need **both** `admin` and `promises:write`: source text and quotes can be contract content, so a read-only detector token (`promises:read`) gets `403`. Design section 1.4 says these are session-only; until the web login exists the admin token is the human step, as for `POST /promises`. Errors are `application/problem+json` with a stable `code`. Mutating routes accept `Idempotency-Key`.

| Route | Behavior |
| --- | --- |
| `POST /sources` | Register a document. Body: `{ title, kind, sensitivity?, text }` **or** `{ title, kind, sensitivity: "public", url }`. `kind`: `terms contract compliance policy support call other`. `sensitivity`: `public internal restricted` (default `internal`). `201` new; `200` with `change: "unchanged"` for identical text or `change: "updated"` (new `version`, `previousSha256`) when the same `title` is registered with different text. Re-registering with another `kind` or `sensitivity` is `409 source_metadata_mismatch`. Text is stored with its SHA-256. |
| `GET /sources`, `GET /sources/{id}` | Metadata and the latest import (never the text). Up to 200. |
| `POST /sources/{id}/extract` | Starts a background extraction, `202` with `import` and a `Location`. If the newest import already covers this exact text it is returned (`reused: true`, no model call). A changed document needs a new call. |
| `GET /imports/{id}` | `status` (`queued running ready failed`), `stats` (`chunks candidates unconverted skippedKnown rejected droppedFields`), `errorCode`, and `sourceChangedSince`. |
| `GET /sources/{id}/candidates?state=&limit=` | `state`: `proposed` (default), `confirmed`, `rejected`, `superseded`, `all`. Each item has the proposed fields, exact `quote`, `quoteLocation {start,end,locator}`, `confidence` (the model's own number, not calibrated), `rationale`, `adjustments`, and who resolved it. `unconverted` lists clauses that look like commitments but were not structured, so omissions are visible. |
| `PATCH /candidates/{id}` | Edit `id promise severity owner value scope` of a `proposed` candidate (`null` removes an optional field). `enforce` and `anchors` are rejected. |
| `POST /candidates/{id}/confirm` | Optionally with the same edit fields. Publishes through the same `writePromise` path as `POST /promises`, with `origin: "import"`, links `promise_sources` to the quote, and stores `token:<id>` as `resolved_by_actor`. `201`; confirming again returns `200 replay: true` and writes nothing. Id collision is `409 promise_exists`; fix with an edited `id`. |
| `POST /candidates/{id}/reject` | Body `{ reason }`. The clause is remembered: re-importing the document does not propose it again. |

**Imported promises are not enforced.** Confirming sets no `enforce` and no anchors, so the promise is listed (`severity` as reviewed) but nothing blocks on it until anchors are confirmed in the repo and a person sets `enforce: true` on a `block` promise. Importers never set either.

### Flags, configuration and limits

| Setting | Default | Meaning |
| --- | --- | --- |
| `DIVINA_EXTRACTION` | `off` | The feature flag. Anything but `on` answers extraction with `503 extraction_unavailable` (sources can still be registered). |
| `ANTHROPIC_API_KEY` | unset | With the flag on, the default client is `AnthropicModelClient` (model from `DIVINA_IMPORT_MODEL`). With no key: `503 extraction_unavailable`. A different `ModelClient` can be passed to `buildServer(pool, { imports: { modelClient } })`. |
| `DIVINA_EXTRACTION_ALLOW_RESTRICTED` | off | Set `on` to flag the default client `allowRestricted`. Otherwise a `restricted` source is refused with `403 restricted_not_allowed` before any model call. |
| `DIVINA_SOURCE_MAX_BYTES` | 1 MiB | Largest uploaded or fetched text (`413 source_too_large`); the JSON body limit for this route is this plus 64 KiB. |
| `DIVINA_EXTRACT_MAX_CHARS` | 200000 | Largest source sent to a model (`413 source_too_large_for_extraction`). |
| `DIVINA_EXTRACT_PER_HOUR` | 20 | Extractions an org may start per rolling hour (`429 extraction_rate_limited`, with `Retry-After`). |
| `DIVINA_EXTRACT_ACTIVE_PER_ORG` | 2 | Queued plus running jobs per org (`429 extraction_busy`). |
| `DIVINA_EXTRACT_CONCURRENCY` | 2 | Jobs one server process runs at once. |

The request cost of a model call is the caller's org; there is no spend cap beyond these counts.

### URL fetch is SSRF-safe

Only `public` sources can be fetched by URL (internal and restricted text is uploaded). `src/fetch-source.ts`: `https` only, default port only, no credentials in the URL; every address the host resolves to must be public (loopback, private, link-local including `169.254.169.254`, CGNAT, multicast, reserved, IPv4-mapped IPv6 are refused); the connection is pinned to the checked address, so DNS cannot change between check and connect; redirects are followed manually (at most 3) and every hop is re-checked; 10 s total timeout; response capped at the source size limit; only `text/plain`, `text/markdown` and `text/html` (converted to plain text with a small built-in converter, not a renderer) with identity encoding and valid UTF-8; the request carries a fixed set of headers, never cookies or authorization. Failures: `400 url_blocked|url_scheme|url_credentials|url_port|url_invalid`, `422 fetch_*`. Not covered: a public site that serves different text to the server than to a browser, and PDF/DOCX (not supported yet).

### The job queue and its limits

`imports` rows are the durable state (`queued`, `running`, `ready`, `failed`). Execution is **in-process**: a bounded FIFO in the API server that sets the org for each job and runs under the same row-level security. This is deliberately simple. Limits: a job running when the process dies is not resumed; its row is marked `failed` / `interrupted` after 15 minutes the next time that org starts an extraction, and the caller starts it again. There is no cross-process worker, so several API replicas each run their own jobs and a restart loses queued ones. A shared worker needs a claim function that can look across orgs (the runtime role cannot, by design), which is not built. If the source text changes while a job runs, the job fails with `source_changed` rather than storing offsets for old text. Failures record only an `errorCode`; provider error text and document text are not stored or logged.

### Review semantics worth knowing

Re-import: a clause already proposed, confirmed or rejected for the same source is not proposed again (`skippedKnown`); a still-`proposed` candidate whose quote has left the document becomes `superseded`. Matching is by exact quote text, so a reworded clause is a new candidate. "Update this existing promise?" matching against active promises is not built.

### Audit

Every resolution records the actor (`token:<id>`) and time on the candidate (`resolved_by_actor`, `resolved_at`, `edited_by`), and the promise revision's `created_by` carries the same actor, exactly as `POST /promises` does. The hash-chained `audit_events` table from the schema is not written yet (nothing in the server writes it on main); wire these actions into it when it lands.

### Not done

Approver role for confirming `block` promises (no roles on tokens yet), per-source group visibility, encrypted storage of restricted text (stored as plain text in Postgres, rely on disk/database encryption), PDF/DOCX/paste-clause input, the review UI, support-ticket importer, extraction-quality numbers from a real model (only the fake-client harness in `packages/importers` exists).

### Database grants for the runtime role

Add to the M1 grants:

```sql
grant select, insert on source_documents, imports, import_candidates, import_unconverted to divina_app;
grant insert on promise_sources to divina_app;
grant update (body, sha256, uri, version, updated_at) on source_documents to divina_app;
grant update (status, stats, error_code, finished_at) on imports to divina_app;
grant update (state, proposed, edited_by, resolved_by_actor, resolved_at, resulting_promise_id, reject_reason)
  on import_candidates to divina_app;
```

Migration `0040_import_pipeline.sql` extends `source_documents`, `imports` and `import_candidates` and adds `import_unconverted`, all with the tenant RLS policy.
