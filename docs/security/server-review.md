# Security review: apps/server (M1 to M2.5)

Independent review of the Fastify + PostgreSQL server at commit `0887f83` (main), against `docs/hosted/design.md` section 7. Reviewer: a separate agent from the authors. Every claim below was either run against the real server and a local PostgreSQL (`DATABASE_URL=postgres://$(whoami)@localhost:5432/postgres`, a throwaway database and role per run) or is labelled as read-only analysis.

Reproductions live in `docs/security/probes/` (`.txt` so the test runner does not pick them up; copy to `apps/server/test/*.test.ts` and run `DATABASE_URL=... npx vitest run <file>`). The probes connect as a non-owner role with the same grants as `infra/scripts/init-postgres.sh` (full DML on all tables by default privileges), because the existing tests use narrower grants than a real deployment.

## Summary

| # | Severity | Finding | Status |
| --- | --- | --- | --- |
| F-01 | **High** | Quadratic regex in the PROMISES.md parser lets one authenticated request stall the whole server (1.5 to 3 s per 60 KiB request) | **Fixed in this PR**, with a failing test first |
| F-02 | Medium | Audit actor can be forged through `confirmedBy`, plus CSV formula injection in the audit export | Reported |
| F-03 | Medium | "Counts-only" impact leaks the exact distribution of contract terms through `proposed` values; no small-count floor | Reported |
| F-04 | Medium | Rate limiting only applies after a successful token lookup; unauthenticated floods are unlimited and cost DB round trips | Reported |
| F-05 | Medium | Scope model diverges from design 7.5: tokens can edit promises (`admin` + `promises:write`) and import accounts (`admin`) | **Fixed**: operator writes need a human session; see F-05 below |
| F-06 | Medium | A holder of the owner role can rewrite audit history and re-chain it undetected (no external anchor or keyed MAC) | Optional external HMAC checkpoints protect the recorded prefix. |
| F-07 | Low | A project-restricted token can probe promise slugs of sibling projects via `409 promise_exists` | Reported |
| F-08 | Low | The deployed runtime role has full DML on every table (including `api_tokens`, `approval_sessions`, `users`); tests never exercise this | Reported |
| F-09 | Low | No `statement_timeout`; webhook delivery holds a pooled connection and a row lock during outbound HTTP | Reported |
| F-10 | Low | Unbounded growth: sync-base snapshots written on `GET /export`, idempotency tables never pruned, no cap on promises per project | Reported |
| F-11 | Low | Finding `excerpt` is free text that may carry source code; only diff headers are blocked | Raw responses omit excerpts, including legacy rows. New rows store reason metadata only. |
| F-12 | Info | Compose stack cannot start as shipped (migrate env var and missing migrations in the image); maintenance timer disabled for `divina_app` | Bundle startup fixed. Runtime application hardening verified on arm64 and checked in CI. |
| F-13 | Info | Webhook signing secret stored in plaintext; no replay timestamp; version header; no security headers; 5xx errors are not logged | Reported |

No critical findings. I found no cross-tenant read or write path (section "Checked and found clean").

## Route-by-route scope table

"Enforced" is the scope check in code (`withOrg`/`withProject` in `server.ts`; `authenticateHuman` in `audit.ts` for human sessions). "Design 7.5" is what the design table says. The right-hand column was **measured**: for each route I issued a token holding exactly one scope (org-wide) and recorded which single scopes got past the scope gate (`docs/security/probes/security-matrix.test.ts.txt`). A status in brackets is the route's response after the gate (400/404/428 = reached the handler with an empty body).

| Route | Required scope enforced | Design 7.5 | Measured single-scope pass | Mismatch |
| --- | --- | --- | --- | --- |
| `GET /healthz` | none | n/a | n/a | none (unauthenticated by design) |
| `GET …/promises` | `promises:read` | `promises:read` | `promises:read` | none |
| `GET …/promises/:id` | `promises:read` | `promises:read` | `promises:read` | none |
| `GET …/export` | `promises:read` | `promises:read` | `promises:read` | none (it also writes a base snapshot, F-10) |
| `POST …/promises` | human session, `admin` or `editor` | "edit promises: session only" | no token passes (`403 human_required`) | none (F-05 fixed) |
| `PUT …/promises/:id` | human session, `admin` or `editor` | session only | no token passes | none (F-05 fixed) |
| `POST …/sync/import` | `sync:write` | `sync:write` | `sync:write` | none |
| `PUT …/promises/:id/anchors` | `sync:write` token, **or** human session `admin`/`editor` | `sync:write` | `sync:write` | none (F-05 fixed: `promises:write` alone no longer passes) |
| `POST …/findings` | `findings:write` (impact in the body also needs `impact:read`) | `findings:write` | `findings:write` | none |
| `GET …/findings`, `GET …/findings/:id` | `findings:read` | `findings:read` | `findings:read` | none |
| `GET …/impact` (project) | `impact:read` | `impact:read` | `impact:read` | none |
| `GET/POST /v1/orgs/:org/impact` | `impact:read` and an org-wide token | `impact:read` | `impact:read` | none |
| `POST /v1/orgs/:org/accounts/import` | human session, `admin` | "importer", not a token | no token passes | none (F-05 fixed) |
| `POST /v1/orgs/:org/approvals` | `approvals:request` | `approvals:request` | `approvals:request` | none |
| `GET /v1/orgs/:org/approvals/:id` | token: `approvals:request`, restricted to the token's projects; session: admin, or the routed approver | status via `approvals:request` | `approvals:request` | none |
| `POST …/approvals/:id/withdraw` | `approvals:request`, requester token only | `approvals:request` | `approvals:request` | none |
| `GET /v1/orgs/:org/approvals` | human session, role admin or approver | session only | no token passes (`403 human_required`) | none |
| `POST …/approvals/:id/decision(s)` | human session; not the requester; routed approver or admin | session only | no token passes | none |
| `GET/PUT/DELETE …/approval-routing`, `PUT …/webhook-secret` | human session, admin | session only | no token passes | none |
| `GET /v1/orgs/:org/audit`, `…/audit/verify` | human session, admin | session only | no token passes | none |

Credential edge cases, measured: other org's token on this org's route `403 tenant_forbidden`; token restricted to `web` on `mobile` `403 project_forbidden`; the same token on a nonexistent project `403 project_forbidden` (no existence oracle for restricted tokens); revoked `401`; expired `401`; a token secret re-bound to another org/id `401`; upper-cased `DVN_` prefix `401`.

## Findings

### F-01 (High, fixed): quadratic regexes in the PROMISES.md parser stall the server for all tenants

- Where: `packages/spec/src/parse.ts:162` (`/^##(?!#)\s+(.*?)\s*$/`) and `:177` (`…(.*?)\s*$`), reached from `apps/server/src/validation.ts` (`readRecord`, every promise write and approval `proposedChange`) and `apps/server/src/sync.ts` (`readMarkdown`, which also runs the same heading regex itself, so the cost is paid twice).
- Reproduction (real server, real Postgres, body limit respected): `POST …/sync/import` with `Content-Type: text/markdown` and body `"## a" + " " * 60000 + "x\n"` returned `400` after **1540 ms**. `POST …/promises` with a promise of `"x" + " " * 30000 + "x"` returned `201` after **414 ms** (and stored it). Parser alone: 60 KB heading line 1451 ms; 32 KB 409 ms; 16 KB 105 ms (quadratic). Node is single-threaded, so every tenant's requests wait. Any token with `sync:write` or `admin`+`promises:write` can repeat this at 600 requests per minute.
- Impact: a single hostile or compromised CI token takes the multi-tenant API offline.
- Fix (committed, `apps/server/src/validation.ts`, `sync.ts`): reject any run of 256 or more non-newline whitespace characters before parsing, in both entry points. Test: `apps/server/test/security-input-limits.test.ts` failed first (commit `1a704c0`), passes with the fix (commit `865fa12`); the same payloads now return `400` in a few milliseconds. Ordinary text with double and triple spaces is still accepted (third test).
- Remaining: the regexes themselves still live in `packages/spec` (outside this review's write scope). A proper fix is to replace `(.*?)\s*$` with `(.*\S)?\s*$`-style trimming or `trimEnd()` in `parse.ts`; the free CLI and Action parse repository files, so they are not exposed to a remote attacker but would stall on a hostile PR. Also quadratic but milder: an unclosed `<!--` repeated 16000 times in 64 KB costs about 196 ms (`parse.ts:104`, `sync.ts` comment regex); not fixed.

### F-02 (Medium): audit attribution is attacker-controlled through `confirmedBy`; CSV export is formula-injectable

- Status: fixed with authenticated token attribution and formula-safe CSV cells. Fix commit `b008b71`. Regression commit `2281d2c` adds `apps/server/test/security-hardening.test.ts` coverage for both and verifies the chain across earlier rows.

- Where: `apps/server/src/sync.ts:130-138` (`confirmedBy` accepts any single line up to 256 chars), `:236` (stored as `confirmed_by`), `migrations/0030_approval_audit.sql:260` (trigger uses `confirmed_by` as the audit actor), `:180-181` (any string matching `^(token|user|system):.+` becomes actor kind and id), `apps/server/src/audit.ts:73-76` (CSV cells only quote, they do not neutralise a leading `=`, `+`, `-`, `@`).
- Reproduction: with a `sync:write` token, `PUT …/promises/forge/anchors` with `{"anchors":{"literals":["30"],"confirmed":true},"confirmedBy":"user:=HYPERLINK(\"http://evil.example\",\"x\")"}` produced the stored audit row `actor_kind=user, actor_id==HYPERLINK("http://evil.example","x"), action=anchors.revised`. A second call with `confirmedBy: "user:<any uuid>"` wrote an `anchors.revised` event attributed to that UUID as a human user. Opening the CSV export in a spreadsheet evaluates the formula.
- Also observed: unconfirmed anchor revisions, `promise.created` and token-initiated changes are attributed to `system:operator` (the token id is not recorded) because the trigger has no token context. The attributable audit trail for CI-token writes is therefore partial.
- Impact: a leaked CI token can frame a named human in the tamper-evident log and inject spreadsheet formulas into an admin's export. The hash chain faithfully protects forged content.
- Fix: never derive the actor from request text; set `app.audit_actor` to `token:<id>` in the sync and promise write paths and store `confirmedBy` only in `data`; prefix cells beginning with `= + - @ \t \r` with `'` in the CSV writer.

### F-03 (Medium): counts-only impact is a contract-term oracle

- Status: Fixed. Small counts are suppressed, proposals are limited to declared values, and a database-backed per-token, per-promise budget spans app instances. The typed client has matching decoder coverage. Fix commit `f52e8f5`. Regression commit `1f4454b` adds coverage in `apps/server/test/security-hardening.test.ts`.

- Where: `apps/server/src/impact.ts:59-64, 112-135` (`POST /v1/orgs/:org/impact` accepts `proposed` values; `countImpact` returns exact `inScope` and `conflicting.count`).
- Reproduction (real data: four accounts imported by CSV with `term.refund_window_days` = 7, 30, 30 and 5, the 5 outside scope): proposing `refund_window_days=7` returned `conflicting.count=2`, proposing `30` returned `1`, proposing `31` returned `3`, so the caller learns that exactly one in-scope account has a 7-day term and two have 30. Probing candidate values enumerates the distribution of any contract term; a count of 1 identifies a single customer's term when combined with a scope the caller already knows.
- Impact: the design guarantee "counts only" holds for identities but not for values. Differencing between two requests is also unrestricted (no minimum cohort size, no per-token query budget beyond 600/min).
- Fix: suppress or round counts below a floor (for example fewer than 5 report `"<5"`), cap the number of `proposed` queries per promise per token per hour, and consider removing arbitrary `proposed` keys outside the promise's own `value` keys.

### F-04 (Medium): rate limiting does not cover unauthenticated traffic

- Status: Fixed. Address and organization-selector limits run before authentication and return `Retry-After`. Fix commit `820f7bf`. Regression commit `d513ed5` adds coverage in `apps/server/test/security-hardening.test.ts`.

- Where: `apps/server/src/server.ts:126-127` and `audit.ts:40`: the limiter is keyed by token id and runs only after `authenticate` succeeds; limits are per process.
- Reproduction: 1500 requests with a well-formed but wrong token all returned `401` (none `429`) in 336 ms through one pooled connection; each costs a transaction, a `set_config` and an `api_tokens` lookup.
- Impact: a network attacker can saturate the pg pool (Node default 10) and starve legitimate requests; the 5 s `connectionTimeoutMillis` turns that into errors. No per-IP, per-org-selector or global limit exists.
- Fix: front the API with an edge limit (the shipped `Caddyfile` has none), and add a cheap pre-check (an in-process limiter keyed by the org selector and remote IP) before opening a transaction.

### F-05 (Medium): tokens can do things design 7.5 reserves for human sessions

- Status: **Fixed.** Operator writes now require a server-side human session with the right role, and API tokens keep machine routes only. The original table and reproduction below describe the code before this change; the measured matrix above was re-stated for the changed routes but not re-measured with the single-scope probe, so the "Measured" column for them records what the new automated tests assert (`apps/server/test/sessions.test.ts`), not a re-run of `security-matrix.test.ts.txt`.
- What changed:
  - `POST/PUT …/promises`, every import route (sources, extraction, candidate edit, confirm, reject), `PUT …/promises/:id/anchors` (a person), `POST /accounts/import` and token management (`/tokens`) answer an API token with `403 human_required`, even one holding `admin` and `promises:write`. Roles: `admin` or `editor` publish and review imports; `admin` imports accounts and manages tokens; `viewer` and `approver` get `403 insufficient_role`. The `sync:write` token path for anchors stays, as in design 7.5; `promises:write` alone no longer replaces anchors.
  - Sessions: server-side rows (`approval_sessions`, migration `0080`) with a SHA-256-stored `dvs_` bearer, an 8-hour absolute expiry, in-place secret rotation (the old secret dies, the expiry does not move), logout, administrator listing and revocation, and automatic end when the token that signed in is revoked or expires. Role is read from `memberships` on every request. Issue, rotate and revoke append `session.*` events to the audit chain.
  - Interim token sign-in (`POST …/auth/token-signin`) exchanges an organization-wide `admin` token for a session through an owner-run SQL function; the runtime role has no grant to create users, memberships or sessions and may only rotate a secret and set `revoked_at`.
  - A dedicated sign-in limiter (10 attempts per five minutes per address, 60 per organization slug, every attempt counted) sits in front of the general limits. The web app has its own (8 per five minutes per client) plus a login-form CSRF token (HMAC of an httpOnly `SameSite=Strict` nonce cookie) checked before the pasted token is read.
  - `src/identity.ts` defines the `IdentityProvider` seam and reads OIDC settings (`DIVINA_OIDC_*`) from env, validated at start-up, with no provider named in code.
- Verified by automated tests against real PostgreSQL: token refusal on every operator route and role gating (`sessions.test.ts`, `imports.test.ts`, `tokens.test.ts`, `sync.test.ts`); session lifecycle, rotation, expiry, logout, revocation and issuer-token revocation; the sign-in limiter; the runtime role's lack of identity-creating grants; audit events for session changes and for promise writes attributed to `user:`. Web: sealed cookie and rotation, login CSRF, limiter and the login action (mocked server). End to end on a real stack: `node apps/web/scripts/e2e.mjs` (token refused, session publishes, nonce cookie rendered, logout revokes) and `node e2e/run.mjs` (102 checks, with publish and account import through a session).
- Not done: the OIDC authorization-code flow and user provisioning (configuration is parsed but SSO does not exist, so people still sign in with an admin token); web UI for session administration and for the other operator writes; a limiter shared across web or API processes (both are per process, as the existing limits are); idle timeout (sessions have an absolute expiry only); and project restriction for people (sessions are organization-wide, so a person with the `editor` role can write to every project in the organization).
- Original finding:

- Where: `server.ts:208,222` (`admin` + `promises:write` create and edit promises, including `severity: block` and `enforce: true`, with `origin: api`, no approval); `accounts.ts:148` (`admin` imports account PII); `sync.ts:373` (`promises:write` alone may replace anchors).
- Design 7.5: "Anything with a human decision (decide, edit promises, sources, tokens): session only, never a token". The README documents these as M1 "admin publish", so this is a documented divergence, not an accident, but the design table and the code now disagree and a leaked `admin` token is a full-write credential for a project.
- Not found: any route that mints tokens or decides approvals with a token. `dvn_` bearers on human routes get `403 human_required` (matrix above and `approvals.test.ts`). The shared-promise regression test provisions the second project link through its database fixture and checks that a direct revision by a token scoped to one linked project is denied, a project-local anchor edit leaves the sibling's representation intact, and an org-wide operator can revise the shared record.

### F-06 (Medium): owner-role history rewrite is undetectable

- Status: The [external checkpoint command](../../apps/server/README.md#external-audit-checkpoints) signs the head with an operator-held HMAC key, exports it to a new file or stdout, and independently recomputes the chain when verifying the saved prefix. The PostgreSQL integration test covers valid appends, a wrong key, a wrong organization and an authenticated checkpoint with a different prefix hash. Deployments must enable the job and retain trusted checkpoints outside the database owner's control. The interval after the last retained checkpoint remains exposed to owner rewrites.

- Where: `migrations/0030_approval_audit.sql` (`chain_audit_insert`, `verify_audit_chain`, `audit_heads`).
- What is protected: row edits and deletes by anyone but the owner are blocked by triggers; modification of a row, deletion of the oldest row, deletion of the tail row and a changed checkpoint are each detected by `verify_audit_chain` (verified by the existing `approvals.test.ts` "detects changed and deleted rows").
- Reproduction: as the owner I disabled `audit_events_no_update`, changed the actor of the first event, recomputed `prev_hash`/`hash` for every event with the same SQL the trigger uses and updated `audit_heads`. `verify_audit_chain` returned `true` (15 events; `false` after the edit alone). The hash is an unkeyed SHA-256 and the checkpoint lives in the same database. In the compose bundle the owner is the Postgres superuser.
- Impact: tamper evidence holds against the app role and accidental damage, not against a malicious operator or an attacker who obtains the migration credential.
- Fix: periodically export `(org, seq, hash)` to storage the operator cannot write (object store with retention lock, or a signed transparency log), and optionally key the chain with an HMAC secret held outside the database.

### F-07 (Low): cross-project slug probe

- Status: Fixed. For a project-restricted token, a slug conflict outside its accessible projects returns the ordinary promise-not-found problem. Fix commit `dcb4c76`. Regression commit `c588d7f` adds coverage in `apps/server/test/security-hardening.test.ts`.

- Where: `promises.ts:138`. Reproduction: a token restricted to project `mobile` (`admin`, `promises:write`) posting a promise whose slug exists only in project `web` got `409 promise_exists`; a fresh slug got `201`. Same-org only; no cross-org effect.
- Fix: return the same response for "exists in another project" as for success-then-conflict, or scope slugs per project.

### F-08 (Low): runtime role over-privileged in the shipped bundle

- Where: `infra/scripts/init-postgres.sh:10` (`ALTER DEFAULT PRIVILEGES … GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO divina_app`). The tests and the README grant column-level privileges; the compose stack does not, so the deployed privilege set is never tested.
- Observed with the compose-style grants: RLS still isolated tenants (below), the app role cannot execute the definer functions, and an `audit_events` insert without a tenant is rejected by RLS. But `users` (email PII) has no RLS and is fully writable, and `api_tokens`, `approval_sessions` and `memberships` can be rewritten by any SQL executed as the app role (for example after a future injection bug).
- Fix: replace default privileges with the README's explicit grants, plus `revoke` on `users` and `schema_migrations`.
- Status: The bundle revokes the previous blanket defaults. The API tests use the deployed grants. Human authentication still reads the RLS-scoped session lookup columns. Token management can insert new hashes and set revocation fields, and cannot replace existing hashes or scopes.

### F-09 (Low): no statement timeout; DB connection held during outbound HTTP

- Status: Fixed. Runtime connections have statement and idle transaction timeouts. Webhook jobs are leased in a short transaction and delivered after the connection is released. Fix commit `1717686`. Regression commit `df2a5d8` adds coverage in `apps/server/test/security-hardening.test.ts`.

- `db.ts` sets no `statement_timeout`/`idle_in_transaction_session_timeout`. `countImpact` is O(promises x accounts) with up to 100 promises. `deliverNextWebhook` (`notify.ts:144`) holds a transaction, a pooled connection and a `for update` row lock while it waits up to 4 s on an admin-chosen HTTPS endpoint. Not measured under load.
- Fix: set role-level timeouts (`alter role divina_app set statement_timeout = '10s'`) and deliver webhooks outside the transaction.

### F-10 (Low): unbounded growth

- Status: Fixed. Maintenance prunes replay state, Markdown exports retain sync baselines, and each project has a configurable promise cap. Fix commit `213260c`. Regression commit `e31cc0c` adds coverage in `apps/server/test/security-hardening.test.ts`.

- `GET …/export` runs read-write and inserts a snapshot row (`sync.ts` `rememberBase`) for every distinct project state, with the full promise list as JSON; `idempotency_keys`, `check_idempotency_keys` and `approval_idempotency_keys` have no expiry; no limit exists on promises per project, and export returns them all in one response.
- Fix: TTL job, cap per project, paginate or stream the export.

### F-11 (Low): findings accept source-like text

- Status: Finding creation, listing, detail, and idempotent replay omit excerpts, including excerpts from rows written by older releases. New rows store only reason metadata. Valid legacy input still participates in the idempotency hash for client compatibility. The PostgreSQL regression test verifies those paths. Historical excerpts remain in database rows and backups, and other free-text metadata still requires safe input from clients.

- `findings.ts:75-77`: `reasons[].excerpt` (120 bytes) and `verdict` (2048 bytes) are client text; only strings starting with diff headers are rejected. Design 7.1 says source and changed lines never leave the client. A client bug or a hostile agent can still upload code.

### Source visibility

Tenant isolation remains enforced by PostgreSQL RLS. Server queries check source visibility with invoker functions using the verified request's transaction-local identity. Provenance comes from database source links, including earlier promise revisions and sourced account scope. A hidden match hides the whole finding, including the raw JSON detail and its excerpts, verdict and aggregate impact. Approval reads and webhook delivery also check any linked finding. [Source visibility API](../../apps/server/README.md#source-visibility)

Older sources migrate to `org-wide`, which retains the original access under each route's permissions. A human organization administrator can change visibility. Approved machine tokens are selected by token UUID, and named groups or roles apply to current human membership. The API checks access again before replaying source-derived responses or claiming a webhook retry. The database operator, backups, and copies previously sent to API or webhook clients remain outside these request-time controls.
- Fix: drop `excerpt` from the wire format, or document it as untrusted and out of scope for the "no source" promise.

### F-12 (Info): the shipped compose stack cannot start, and webhooks would not run

- `infra/compose/docker-compose.yml:36` passes `DATABASE_URL` to the migrate service, but `apps/server/src/migrate.ts:33` only reads `DATABASE_ADMIN_URL` and exits 1; `infra/README.md:12` also says `DATABASE_URL`. `Dockerfile.server:20-22` copies only `dist`, `node_modules` and `package.json` into the runtime stage, but `migrate.ts` reads `../migrations/` relative to `dist`. `server` depends on migrate completing, so the stack stays down. Not verified by building the image (no Docker here); based on reading.
- Verified by query: `divina_app` cannot execute `approval_maintenance_orgs()` (revoked from public), so the `onReady` check in `approvals.ts:389` leaves the maintenance timer off and webhook jobs would never be delivered in that deployment. Approval and exception expiry are computed at read time, so no security decision depends on the timer.
- Status: Fixed in the bundle and verified with local PostgreSQL and Compose configuration validation. Container builds, startup and proxy routing await a Docker daemon.
- Update (2026-12-04): the images now build, the stack boots on a real Docker daemon, and the proxy, rate-limit and backup/restore behaviour was verified in containers; see `infra/README.md#verified-on`.
- The [container hardening check](../../infra/README.md#check-application-container-hardening) passed on arm64 under Docker 29.5.2 and Compose 5.5.1 and now runs in CI. It boots the private stack and checks non-root execution, a read-only root filesystem, dropped capabilities and no-new-privileges for the application services. Live webhook delivery and container maintenance timer verification remain open.

### F-13 (Info)

- Status: Fixed. Versioned timestamped signatures, encrypted webhook keys, API security headers, sanitized 5xx logging, and throttled token-use updates are covered. Fix commit `531024e`. Regression commit `3c805e3` adds coverage in `apps/server/test/security-hardening.test.ts`.

- `approval_webhook_secrets.secret` stores the 32-byte signing key in plaintext (`0030_approval_audit.sql:57`); design 7.3 says the database holds only a `secret_ref`. Signatures have no timestamp, so a captured delivery can be replayed (the `x-divina-delivery` id allows receiver-side deduplication).
- `x-divina-server-version` is sent on every response (`server.ts:97`); no `x-content-type-options`/HSTS headers (Caddy adds none); the global error handler returns generic bodies but never logs 5xx errors, so production failures are invisible.
- `last_used_at` is never updated; token revocation is possible only in the database (no endpoint).

## Checked and found clean (with evidence)

- **Tenant isolation, database layer.** Inventory query on a fresh migrated database: every public table has `relrowsecurity` and `relforcerowsecurity` and a policy, except `users` and `schema_migrations` (global by design). With the compose-style grants and no `app.org_id`, every one of the tenant tables returned 0 rows; with org B set, none returned a row of org A (`P7` in the probes). A cross-tenant insert with no tenant set is refused by RLS.
- **Pool contamination.** All tenant settings use `set_config(..., true)` inside `transaction()`. After a request on a pool of size 1 the next query on the same connection saw `app.org_id = ''` (`P7`). A failed `rollback` discards the connection (`db.ts`).
- **SECURITY DEFINER functions.** `chain_audit_insert`, `audit_admin_change`, `audit_approval_change`, `append_audit_event`, `approval_maintenance_orgs` set `search_path = public, pg_temp`; the last two are revoked from public and the app role has no execute (`has_function_privilege` false). The trigger functions only touch the row's own `org_id`. `verify_audit_chain` and `approval_exception_active` are invoker functions and return nothing across tenants under RLS. No views exist.
- **SQL injection.** Every query is parameterised. The only template interpolations in SQL are compile-time constants (`approvalSelect`, `details`/`visible`, `auditColumns`, a literal `for update` toggle). No user string reaches SQL text.
- **IDOR.** Finding, approval, promise and project ids are always combined with the token's `org_id`, and (for restricted tokens) the project filter. Cursors are base64url of a validated slug or uuid. Wrong-org and wrong-project access is `403`, nonexistent resources `404`, and the two do not distinguish existence of other orgs.
- **Token handling.** Opaque 256-bit secret, SHA-256 stored, public UUID selectors, `timingSafeEqual` against a dummy hash when the row is missing, mandatory `expires_at`, `revoked_at` honoured, expiry evaluated with `statement_timestamp()`. Re-binding a secret to another org/id fails; the token regex is anchored.
- **Authorisation of humans.** `dvn_` bearers are rejected on human routes; a requester cannot decide its own approval (`requester_user_id`); two-person approval needs two distinct users and matching outcomes; decisions lock the approval row `for update`. Covered by `approvals.test.ts`.
- **Webhook SSRF (read plus executed).** `webhookTarget` rejected, in my run: 127.0.0.1, `0x7f.1`, `2130706433`, `[::ffff:127.0.0.1]`, `[::1]`, userinfo URLs, `example.com@127.0.0.1`, `localhost.`, `*.internal`, 169.254.169.254, NAT64 `64:ff9b::`, 6to4 `2002::`, octal `0177.0.0.1`, 100.64/10, `fe80::`, plain `http`, backslash tricks, fragments, `127.1`, and `[::ffff:a00:1]`. A DNS answer mixing a public and a private address was rejected as a whole, and a mapped IPv6 answer was rejected (stubbed resolver, no network). Delivery pins the resolved address and sets SNI to the hostname, so a later rebinding cannot redirect the connection; redirects are not followed; the response body is never read; retries stop after three attempts. Ports other than 443 are allowed on public hosts (accepted risk).
- **Request limits and parsing.** 64 KiB body limit, 15 s request timeout, `maxParamLength` 400, limits clamped to 500, CSV capped at 1000 rows and 64 columns, prototype-polluting CSV headers go through null-prototype objects, malformed URL/JSON return generic problem details, a 9000-level nested JSON body was parsed and rejected without crashing (`/healthz` stayed 200), `text/plain` is disabled and the Markdown and CSV parsers are scoped to their routes. Apart from F-01 I found no other regex or grammar with super-linear behaviour in `@getdivina/spec` (the literal tokenizer is a single linear pass).
- **Data exposure.** Request logging is off; the response log carries only request id and status; the existing test asserts that tokens and private citations are absent from trace-level logs. Error bodies never include stacks. `Cache-Control: private` with validators on reads and `no-store` on everything else; ETags are over per-project content including the project uuid, so equal content in two tenants has different validators. The audit stream and `GET /approvals/:id` are admin or routed-approver only.
- **Audit chain.** Detects changed rows, deleted oldest or newest rows and checkpoint divergence for non-owners (F-06 for the owner caveat); sequence allocation and the previous-hash read happen under a row lock on `audit_heads`, so concurrent writers cannot fork the chain.
- **Secrets and config.** No credentials in the repo (searched `git grep` for password/secret/token literals; only `.env.example` placeholders); compose requires both passwords with `:?`; only the proxy publishes ports (80/443), the database and application networks are `internal`; the server image runs as `node` with `no-new-privileges`; the server refuses to start unless its role is non-superuser, non-`BYPASSRLS`, and owns no RLS table (`assertRuntimeRole`). No CORS headers are set, which is correct for a bearer-token API with no cookies.

## What I could not verify

- **The URL import fetcher and the document-import pipeline**: they are not in this tree (another worker is building them). The SSRF checks above cover only the webhook notifier.
- **Live outbound webhook delivery** (real DNS, TLS, redirects): tests used stubbed resolvers and transports; no network.
- **The Docker images and compose stack** were not built or started (no Docker here). F-12 is from reading and from querying privileges directly. (Update 2026-12-04: since built and booted; see `infra/README.md#verified-on`.)
- **Web sessions** (`dvs_` issuance, expiry policy, CSRF): no issuing endpoint exists yet; I tested only how sessions are consumed.
- **Behaviour under load** (F-04, F-09): shown by request counts and timings on a single connection, not by a load test.
- **`packages/*`, `action/`, `apps/web`** outside what the server imports from `@getdivina/spec`.
- **GitHub OIDC token exchange** (design 7.5 "Proposed", M3): not implemented.
