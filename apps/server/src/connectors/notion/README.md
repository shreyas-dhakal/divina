# Notion connector

Kind: `documents`. Read-only. Pulls pages from a Notion database, or a root page and its direct child pages, and converts
blocks to markdown for the importer.

## Credentials and permissions

- Internal integration token, sent as `Authorization: Bearer <token>` (`ctx.credentials.token`).
- Capability needed: **Read content**. No update/insert capability and no user-information capability are needed.
- The integration only sees pages/databases explicitly shared with it (Notion "Connections"). Share the database or root
  page, or `list` returns `not_found`.

## Config keys (strict; unknown keys rejected)

| Key | Notes |
| --- | --- |
| `databaseId` | Notion UUID (dashes optional). Exactly one of `databaseId` / `rootPageId`. |
| `rootPageId` | Notion UUID. Emits the root page (first result page only) plus each direct `child_page`. |
| `maxDepth` | Integer 1-10, default 3. Block nesting levels fetched below a page. |

The host is fixed: `https://api.notion.com`. Header `Notion-Version: 2022-06-28`.

## Endpoints used

- `GET /v1/users/me` for `check()`.
- `POST /v1/databases/{id}/query` with `page_size`, `start_cursor`, `sorts` and, for `since`, a
  `{timestamp: "last_edited_time", last_edited_time: {on_or_after}}` filter.
- `GET /v1/pages/{id}` for the root page.
- `GET /v1/blocks/{id}/children?page_size=100&start_cursor=` for page content (all pages followed, recursion to `maxDepth`).

## Behaviour and limits

- `limit` is capped at 100 (Notion `page_size` max), default 20. `nextCursor` is Notion's `next_cursor`.
- Root-page mode: `since` is applied client-side against `last_edited_time`.
- Block conversion: headings, paragraphs, bulleted/numbered lists, to-dos, toggles, callouts, quotes, code, dividers,
  equations, tables, bookmarks. Images/files are dropped. Child pages/databases appear as a `[Subpage: ...]` line and are
  not inlined. User mentions are rendered as `@user` (no names).
- At most 5000 blocks per page. Retries: 4 attempts, 500ms doubling to 8s, `Retry-After` honoured; a Retry-After over
  30s is surfaced immediately as `rate_limited` with `retryAfterMs`. Redirects are refused.
- Archived pages are skipped.

## API docs followed

- https://developers.notion.com/reference/intro, /reference/request-limits, /reference/versioning
- https://developers.notion.com/reference/post-database-query, /reference/post-database-query-filter
- https://developers.notion.com/reference/get-block-children, /reference/block, /reference/rich-text
- https://developers.notion.com/reference/get-self

## Unverified

Written from memory of the docs with no network access; none of these were checked against the live API.

- Whether a page's `last_edited_time` advances when only nested child blocks change (affects `since`).
- Root-page mode lists only direct `child_page` blocks, not pages nested in columns/toggles or linked databases.
- `$.in_trash` vs `archived` field naming for current API versions (both are checked).
- Retry-After is assumed to be in seconds (HTTP-date also parsed).
- `table_row` cell shape (array of rich-text arrays) and `has_column_header` flag.
- Block-level `last_edited_time` on `child_page` blocks is assumed present in children listings.
- `Notion-Version` is pinned to 2022-06-28; newer versions (e.g. data sources replacing database query) are not supported.
