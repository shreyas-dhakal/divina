# @getdivina/web

**Private, `AGPL-3.0-only`, not published to npm.** Run it from this repository (the open-source packages are the ones on npm). It has not been deployed anywhere.

The Divina web app (Next.js, shadcn/ui base-nova). It is a client of the hosted server in `apps/server` over the `/v1` API, with a "local preview" mode that reads a `PROMISES.md` from disk so it still runs with no server.

## What it does

- `/promises`: catalogue with a severity filter and text search. Shows severity, enforce, owner, source, scope, value, whether anchors are confirmed, and (server mode) the revision.
- `/promises/[id]`: one promise with its anchors, confirmed state, and in server mode the revision, update time and origin.
- `/settings`: connection summary. `/settings/tokens`: list tokens (prefix, scopes, project, expiry, last used), create a token (the secret is shown once), revoke.
- `/settings/connectors`: manage the project's read-only source connectors (Confluence, Freshdesk, Google Drive, HubSpot, Intercom, Notion, Salesforce, SharePoint, Stripe, Zendesk), grouped as Documents, Accounts and Tickets. Add, edit, enable or disable and delete them; check a connection; start a sync and follow it (polls every 3 seconds, stops when the run ends or after 5 minutes); `/settings/connectors/{id}` shows the run history. See [Connectors](#connectors).
- `/login`: the interim sign-in described below.
- Loading, empty, error (the server's problem-details message and code) and unauthorised states, light and dark themes, responsive layout.
- `/sources`: connect a source (pasted text, or a public URL for public sources), list sources with kind, sensitivity, version and extraction status. `/sources/[id]`: metadata, the latest extraction (extractor, timings, stats, a stale warning when the text changed since), "Run extraction", and the extracted clauses with quote, confidence and rationale. For each proposed clause you can edit the id, promise, severity and owner, **Accept as promise**, or **Reject** with a reason. Clauses the extractor skipped are listed. Needs a token with both `admin` and `promises:write` scopes and project access, and a server with `DIVINA_EXTRACTION=on` and a model client to run extraction.
- `/reports`: promise coverage (anchors confirmed, not confirmed, none, enforced, by severity), open findings and active exceptions, with downloads: a Markdown report and one CSV each for promises, findings and exceptions (`/reports/export?format=md` or `?format=csv&section=promises|findings|exceptions`). CSV cells with leading formula characters, including after whitespace, are prefixed with an apostrophe.
- `/findings`: findings newest first, filtered by severity, repository and promise. `/findings/[id]`: the finding with its evidence per linked promise (kind, path, anchor and the redacted excerpt the server sends), the promise text, impact as the server exposes it, linked approvals, and a form to request an exception.
- `/approvals`: promise changes, exceptions and repository edits, filtered by state and kind. `/approvals/[id]`: the request, proposed change, source citation, recorded decisions and, while pending, a decision form with a required reason. Exceptions show requested, active (with expiry and time left) or expired. `/approvals/audit`: the organisation audit trail, newest first, with the server's hash-chain check.

### Findings and approvals: what to know

- Findings reads and exception *requests* use the signed-in human session: the server lets a session read findings, and lets an `admin`, `editor` or `approver` session request an exception (recorded as `user:<id>`, so the requester can never decide it).
- Listing, reading and deciding approvals, and the audit trail, are **human-session** endpoints on the server, so the signed-in session is used for them too. No separate credential needs pasting. A leftover pasted approver session, if one exists, is only a fallback.
- Decisions: approve (needs a source citation), reject, grant an exception (needs an expiry up to 365 days ahead), and request changes. The server records requests for changes as rejections whose reason begins `Changes requested:`. Every decision needs a reason. Repository edits support approval and rejection. A requester cannot decide their own request and the server enforces routing, so a refusal is shown as the server's message.
- Decisions send an `Idempotency-Key`, so resubmitting the same form replays instead of voting twice.
- The audit view shows the latest 200 events. "Chain verified" is the server's own check and cannot detect a rewrite by the database owner ([F-06](../../docs/security/server-review.md#f-06-medium-owner-role-history-rewrite-is-undetectable)).
- Local preview has no findings or approvals and says so.

### How sources and reports map to the server

- The server has no separate "accept" and "convert" steps. **Accept as promise** is the server's `confirm`: it writes a promise from the clause (origin `import`, no `enforce`, no anchors, so it is listed but not code-enforced until anchors are confirmed in the repo). **Save edits** is `PATCH`, **Reject** is `reject` with a required reason.
- There is no weekly report endpoint yet. `/reports` is computed in the app from the promise list, `GET /findings` and `GET /exceptions`. **Open finding** means the finding matched promises and none of its approvals is `approved`. The exceptions lookup checks up to 100 matched promises per pull request for the 20 most recent pull requests with matched findings in the loaded sample. Reading findings needs the `findings:read` scope. Without it the page still shows promise coverage and says why findings are missing. In local preview only promise coverage is shown.

## Connectors

The page is a client of the connector admin API in `apps/server` (`/v1/orgs/{org}/projects/{project}/connectors`, see the server README, "Connectors"). It needs:

- A signed-in **admin** token. Without one the page shows the server's refusal.
- A server with the connectors API. `Sync now` also needs the sync route (`POST …/connectors/{id}/sync`); on a server without it the action shows the server's error.
- `DIVINA_CONNECTOR_ENCRYPTION_KEY` set on the **server**. Without it, adding a connector, replacing credentials and checking a connection answer `503 connector_encryption_unavailable`; the page shows that message and names the setting. Listing, renaming, enabling and deleting still work.
- Not local preview mode: there the page says connectors are unavailable.

Credentials are write-only. They go from a password input to the server in one request, are never prefilled, kept in client state or put in a URL, and any server message that quotes them is scrubbed before it is shown. Editing offers "Replace credentials" instead of showing the old ones. The inputs are cleared on submit, so after a rejected submit you retype them.

Per-connector guidance (credential, required scopes, config keys, example config) lives in one typed map, `lib/connector-help.ts`. When you add a connector to the server, add its entry there: a test fails if a registered connector has no entry. A type without an entry still works with a generic form. Error codes are explained in `lib/connector-status.ts`.

## Run it

From the repo root:

```sh
pnpm install
pnpm build                          # the app imports the built @getdivina/spec
pnpm --filter @getdivina/web dev       # http://localhost:3000/promises
```

Production: `pnpm --filter @getdivina/web build && pnpm --filter @getdivina/web start`.

## Configuration

All configuration is by environment variables, read on the server only.

| Variable | Meaning |
| --- | --- |
| `DIVINA_WEB_SOURCE` | `server` or `local`. Default: `server` if `DIVINA_SERVER_URL` is set, else `local`. |
| `DIVINA_SERVER_URL` | Base URL of `apps/server`, for example `http://127.0.0.1:3000`. |
| `DIVINA_ORG` | Organisation slug to show. |
| `DIVINA_PROJECT` | Project slug whose promises the catalogue shows. |
| `DIVINA_SESSION_SECRET` | At least 32 random characters. Seals the session cookie. Keep it secret and stable: changing it signs everyone out. Generate with `openssl rand -hex 32`. |
| `DIVINA_TRUST_PROXY` | `true` only when a trusted reverse proxy sets `X-Forwarded-For`. Keys the sign-in limiter on the client address and forwards it to the server. Default `false`: one shared bucket. |
| `DIVINA_COOKIE_SECURE` | `true` or `false`. Default `true` in production builds, `false` otherwise. Set `false` only to run `next start` over plain http on a trusted machine. |
| `DIVINA_PROMISES` | Local mode only: path to the PROMISES.md. Relative paths resolve from `apps/web`. Default: the repo's `examples/PROMISES.md`. |

A server-mode configuration with missing values shows what is missing instead of crashing.

Example against a local server (see the [server setup](../server/README.md) to start one and get an organization-wide admin token with `bootstrap acme web promises:read,admin 1 org-wide`). Run the web app on a separate port:

```sh
export DIVINA_SERVER_URL=http://127.0.0.1:3000 DIVINA_ORG=acme DIVINA_PROJECT=web
export DIVINA_SESSION_SECRET=$(openssl rand -hex 32)
pnpm --filter @getdivina/web dev --port 3001
```

Open `http://localhost:3001/login` and paste the token.

## Sign-in is interim

`docs/hosted/design.md` intends SSO or magic-link sessions for people (section 1.6). That needs an identity provider. What exists today replaces the old "bearer in a cookie" with real server-side human sessions, and keeps the provider swappable:

- You paste an **organization-wide admin API token** once at `/login`. The web server sends it to the server's `POST /v1/orgs/{org}/auth/token-signin` and gets back a **human session** (`dvs_…`). The token is not stored: not in the cookie, not in the session, not in a log. A project-restricted token, or one without `admin`, is refused.
- The session lives **on the server** (a revocable row, 8 hours at most, never past the token's expiry). The web app keeps only its bearer, sealed with AES-256-GCM (key derived from `DIVINA_SESSION_SECRET`) in an `httpOnly`, `SameSite=Lax`, `Secure` (production) cookie whose `Max-Age` matches the session. The API client runs only in server components and server actions, so neither the bearer nor a token reaches HTML or client JavaScript.
- **Rotation.** A mutating action swaps the bearer for a fresh one once it is an hour old, and the server invalidates the old secret at once, so a stolen older cookie stops working. Rotation does not extend the expiry.
- **Logout** revokes the session on the server and then drops the cookie. An administrator can also list and revoke sessions through the API (`GET /v1/orgs/{org}/sessions`, `DELETE …/sessions/{id}`), and revoking the token a session was signed in with ends it.
- **Roles.** The role comes from the server on every request. Publishing, import review, account import and token management need a session with the right role (`admin`, or `editor` for publishing); API tokens are refused there. The app currently exposes Settings > Tokens, which needs an `admin` session. The catalogue is read-only and works for any role.
- **Login-form CSRF.** `/login` gets an `httpOnly`, `SameSite=Strict` nonce cookie from `proxy.ts`, and the form carries `HMAC(DIVINA_SESSION_SECRET, nonce)`. The sign-in action checks it before it reads the pasted token or spends a rate-limit attempt, so a cross-site page cannot sign a visitor in as someone else. Every mutating form after sign-in carries a per-session CSRF token, compared in constant time, and Next.js server actions also check the request origin.
- **Sign-in rate limit.** The sign-in action allows 8 attempts per client per 5 minutes (every attempt counts, successful or not), in memory per web process. Without `DIVINA_TRUST_PROXY=true` all visitors share one bucket, which is stricter, not looser. With it, the client is the address your trusted proxy appends to `X-Forwarded-For`, and the web app forwards it so the server's own sign-in limiter (a second, shared line: 10 per 5 minutes per address by default) can tell clients apart.
- **OIDC-ready.** The server's `IdentityProvider` interface and the `DIVINA_OIDC_*` settings are in place (see the [server README](../server/README.md#identity-providers)), but the authorization-code flow and the web callback are **not built**. Until they are, this paste-a-token form is the only sign-in. Replace the form and `app/actions.ts` `login` when a provider exists; sessions, rotation, logout and roles stay as they are.

Not done: an OIDC or magic-link sign-in, a UI for listing or revoking other people's sessions, UI for the other operator writes (publish, import review, account import; the API is session-only and ready), and a shared (multi-instance) web rate limiter.

## Tests

```sh
pnpm --filter @getdivina/web test      # vitest: API client, sealed session and rotation, login CSRF, sign-in limiter, the login action (CSRF, limiter and server exchange, with a mocked server), config, token form, file loading, connector client, help map, status and error-code mapping, sync polling (fake timers), credential redaction, findings and approvals client, forms, components and routes (synthetic data, server calls mocked), sources and reports
```

End-to-end, against real Postgres and the real server (needs Node 22.18+, the repo built and an operator `DATABASE_URL`, as in the server tests). It creates a temporary database, runs the `bootstrap` script for an org and an organization-wide admin token, signs in with it to get a human session, publishes the example promises through that session (and checks that the token alone is refused), starts the server and the built app, and fetches `/promises`, `/promises/{id}` and `/settings/tokens` with and without a session, checks the login form's CSRF nonce and that logout revokes the session:

```sh
pnpm build
DATABASE_URL=postgresql://localhost/postgres node apps/web/scripts/e2e.mjs
```

Set `E2E_BROWSER_SCRIPT=/path/to/script.mjs` to run a browser script against the live stack (it receives `WEB_URL` and `API_TOKEN`). Set `DIVINA_COOKIE_SECURE=true` to exercise the production cookie names and flags with a browser that accepts secure cookies on loopback.

The sources and reports pages have their own end-to-end script. It runs the real server with a fake model client (no network, no API key), adds a source, extracts, confirms a clause, reports a finding, and checks the pages and the exports, including a viewer session's refusal:

```sh
pnpm build
DATABASE_URL=postgresql://localhost/postgres node apps/web/scripts/e2e-sources.mjs
```

The script uses the API to seed and change the source. A separate local Chromium smoke test submitted the forms for adding a source, running extraction, saving edits, accepting and rejecting. It used a fake model client.
