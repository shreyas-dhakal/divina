# Confluence Cloud connector (`confluence`, kind `documents`)

Pulls pages from Confluence Cloud as markdown documents. Read-only.

## API followed
Confluence Cloud REST API v2 (https://developer.atlassian.com/cloud/confluence/rest/v2/):
- `GET /wiki/api/v2/pages?body-format=storage&limit&cursor&space-id&sort`
- `GET /wiki/api/v2/spaces?keys=<KEY>&limit=1` (resolve `spaceKey`; also used by `check()` without keys)
- `GET /wiki/api/v2/pages/{id}/labels?limit=250` (only when `labels` is configured)

Host is always `https://<site>.atlassian.net`; redirects are refused.

## Credentials
`token` = Atlassian API token, `extra.email` = the account email. Sent as `Authorization: Basic base64(email:token)`.

## Required permissions
The API-token user needs: Confluence "View" permission on the target spaces (read content) and, for scoped
tokens, the classic scopes `read:page:confluence`, `read:space:confluence`, `read:label:confluence`.

## Config keys (unknown keys rejected)
- `site` (required): subdomain, e.g. `acme` (or `acme.atlassian.net`). Only `[a-z0-9-]` labels accepted.
- `spaceKey` or `spaceId` (at most one; omit for all spaces the user can read).
- `labels`: array (max 25); keep pages having at least one label (case-insensitive).

## Behaviour and limits
- Cursor = the `cursor` query value from `_links.next`; `nextCursor` is null when absent.
- Page size default 50, max 250.
- `since`: the v2 pages endpoint has no modified-since filter, so with `since` the connector sorts by
  `-modified-date` and stops at the first page whose `version.createdAt` is older (nextCursor null).
- `updatedAt` = `version.createdAt`. `text` = storage XHTML converted to markdown (images, attachments,
  unknown macros dropped; code macros kept as fences). `contentHash` = sha256 of `text`.
- Retry: up to 4 attempts on 429/5xx, `Retry-After` honoured (capped at 30 s), else 500 ms exponential.
- 401/403 -> `auth_failed`; 404 -> `not_found`. Error messages never include credentials or response bodies.
- Only current (non-draft) pages are returned (API default `status=current`).

## Unverified
- Exact accepted values of the `sort` parameter on `/pages` (`-modified-date`) were taken from memory of the docs.
- Whether `/pages` accepts a label filter directly: assumed not, so labels cost one extra call per page (N+1).
- Scoped-token scope names above are from memory; classic (unscoped) API tokens need only space View permission.
- Fixtures are hand-written to the documented shape, not recorded from a live site.
