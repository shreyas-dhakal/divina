# Zendesk connector (tickets)

Read-only. Pulls tickets from the Zendesk Support incremental ticket export (cursor-based) as advisory evidence.

## API followed

- Zendesk Support API, Incremental Exports, "Cursor-based incremental export":
  `GET https://{subdomain}.zendesk.com/api/v2/incremental/tickets/cursor.json?start_time={unix}&per_page={n}`,
  then `?cursor={after_cursor}&per_page={n}`. The response has `tickets[]`, `after_cursor`, `end_of_stream`.
- `check()`: `GET /api/v2/users/me.json`.
- Auth: API token, HTTP Basic with username `{email}/token` and password `{api_token}`
  (`Authorization: Basic base64("email/token:apiToken")`).

## Credentials

- `token`: Zendesk API token. `extra.email`: email of the agent/admin the token belongs to (used only in the auth header,
  never emitted, logged or put in errors).
- Required permission: an agent (or admin) user; the account must have API token access enabled
  (Admin Center > Apps and integrations > APIs > Zendesk API). Incremental exports require an agent role.

## Config keys (strict, unknown keys rejected)

- `subdomain` (required): bare subdomain, `[a-z0-9-]`, 1-63 chars. The host is always `https://<subdomain>.zendesk.com`;
  full URLs, dots and ports are rejected (SSRF).
- `tags` (optional): allowlist; only tickets with at least one of these tags are emitted.

## Mapping

`id` -> externalId, `subject`, `description` -> body (plain text, capped at 20k chars), `tags`, `created_at` -> createdAt,
`requester_id` -> requesterRef (opaque numeric id, never an email). Tickets with `status: "deleted"` are skipped.
`url` is `https://<subdomain>.zendesk.com/agent/tickets/<id>`.

## Behaviour and limits

- `since` becomes `start_time` (Unix seconds) on the first page; without it `start_time=0`. Later pages send only `cursor`.
- `limit` is capped to 1000 (documented max `per_page`), default 100.
- 429/5xx retried up to 4 attempts with exponential backoff, honouring `Retry-After` (capped at 30 s), then
  `rate_limited` / `upstream_error`. 401/403 -> `auth_failed`. Redirects are refused.
- The incremental export is rate limited by Zendesk (documented as 10 requests/minute). The tag filter is applied
  client-side, so a page can return fewer items than `limit` (even zero) with a non-null `nextCursor`.
- The `since` window is by ticket update time (the export returns tickets changed since `start_time`).

## Unverified

- That `start_time=0` is accepted for a full first export (docs require a `start_time`; Zendesk may reject times too
  recent, "at least one minute old", and very old values on some plans).
- Whether `description` can be HTML on some accounts; it is treated as plain text per the ticket object docs.
- The agent-UI link pattern `/agent/tickets/<id>` (the ticket object itself has no `html_url`).
- Exact retry behaviour for `Retry-After` HTTP-date form (implemented, not seen in practice).
- The `cursor` is sent un-expired; Zendesk cursors expire after 1 hour, which would surface as `upstream_error`.
