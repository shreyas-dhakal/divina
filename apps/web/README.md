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
- Findings, Approvals, Sources and Report are disabled "coming soon" entries. The server has findings, approval and source APIs. The app's views for those workflows and weekly reporting are open.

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
| `DIVINA_COOKIE_SECURE` | `true` or `false`. Default `true` in production builds, `false` otherwise. Set `false` only to run `next start` over plain http on a trusted machine. |
| `DIVINA_PROMISES` | Local mode only: path to the PROMISES.md. Relative paths resolve from `apps/web`. Default: the repo's `examples/PROMISES.md`. |

A server-mode configuration with missing values shows what is missing instead of crashing.

Example against a local server (see the [server setup](../server/README.md) to start one and get an admin token with `bootstrap`). Run the web app on a separate port:

```sh
export DIVINA_SERVER_URL=http://127.0.0.1:3000 DIVINA_ORG=acme DIVINA_PROJECT=web
export DIVINA_SESSION_SECRET=$(openssl rand -hex 32)
pnpm --filter @getdivina/web dev --port 3001
```

Open `http://localhost:3001/login` and paste the token.

## Sign-in is interim

`docs/hosted/design.md` intends SSO or magic-link sessions for people (section 1.6). That needs an identity provider and session issuance. The server already accepts operator-provisioned human sessions for approvals and audit. Until then:

- You paste an **admin API token** once at `/login`. The app checks it against the server (it must be able to read this project's promises; if it cannot list tokens, Settings > Tokens shows the server's refusal).
- The token is kept **server-side**: sealed with AES-256-GCM (key derived from `DIVINA_SESSION_SECRET`) in an `httpOnly`, `sameSite=lax`, `secure` (production) cookie, valid for 8 hours. The API client runs only in server components and server actions. The token never appears in HTML or in client JavaScript, and the browser holds only ciphertext.
- Every mutating action (create token, revoke token, sign out) requires a per-session CSRF token in the form, compared in constant time. Next.js server actions also check the request origin.
- The UI labels this as the interim mode. A leaked cookie is as strong as the token inside it, and the server's token rules apply (expiry, revocation, scopes).

Not done: sign-in rate limiting and a login-form CSRF token (the sign-in action relies on Next's origin check). Replace this module (`lib/session.ts`, `app/actions.ts`, `proxy.ts`) when OIDC or magic links exist.

## Tests

```sh
pnpm --filter @getdivina/web test      # vitest: API client, sealed session, config, token form, file loading, connector client, help map, status and error-code mapping, sync polling (fake timers), credential redaction
```

End-to-end, against real Postgres and the real server (needs Node 22.18+, the repo built and an operator `DATABASE_URL`, as in the server tests). It creates a temporary database, runs the `bootstrap` script for an org and admin token, publishes the example promises, starts the server and the built app, and fetches `/promises`, `/promises/{id}` and `/settings/tokens` with and without a session:

```sh
pnpm build
DATABASE_URL=postgresql://localhost/postgres node apps/web/scripts/e2e.mjs
```

Set `E2E_BROWSER_SCRIPT=/path/to/script.mjs` to also run a browser script against the live stack (it receives `WEB_URL` and `API_TOKEN`).
