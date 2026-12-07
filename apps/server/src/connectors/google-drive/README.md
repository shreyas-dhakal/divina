# Google Drive connector

Kind: `documents`. Read-only. Pulls Google Docs, plain text and Markdown files from one Drive folder (optionally its
subfolders) as `ConnectorDocument`s.

## Credentials

An OAuth 2.0 access token, sent as `Authorization: Bearer <token>`. The host resolves and refreshes it; the connector
never stores or logs it. Required scope: `https://www.googleapis.com/auth/drive.readonly` (the narrower
`drive.file` does not see files the app did not create). No write scopes are needed or used.

## Config

| Key | Type | Notes |
| --- | --- | --- |
| `folderId` | string, required | Drive folder id (4-128 chars of `A-Za-z0-9_-`). Validated so it cannot break out of the `q` query. |
| `includeSubfolders` | boolean, default `false` | Breadth-first walk of child folders. |
| `mimeTypes` | string[], default all three | Allowlist from `application/vnd.google-apps.document`, `text/plain`, `text/markdown`. PDF and everything else is rejected (out of scope). |

Unknown keys are rejected. There is no host option: requests go only to `https://www.googleapis.com/drive/v3`.

## Endpoints used (Drive API v3)

- `GET /files?q=...&pageSize&pageToken&fields=nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink)&supportsAllDrives=true&includeItemsFromAllDrives=true`
  Query: `'<folderId>' in parents and trashed = false and (mimeType = ... or ...)` plus
  `and modifiedTime >= '<since>'` when `since` is given. A second query (`mimeType = 'application/vnd.google-apps.folder'`,
  **without** `since`, because a folder's modifiedTime does not reflect changes to nested files) discovers subfolders.
- `GET /files/{id}/export?mimeType=text/plain` for Google Docs.
- `GET /files/{id}?alt=media` for `text/plain` and `text/markdown` files.
- `GET /files/{folderId}?fields=id,mimeType` for `check()`; it must be a folder.

Docs followed: https://developers.google.com/drive/api/reference/rest/v3/files/list,
.../files/get, .../files/export, https://developers.google.com/drive/api/guides/search-files,
https://developers.google.com/drive/api/guides/handle-errors.

## Mapping

`externalId` = file id; `title` = name; `url` = `webViewLink` (https only); `updatedAt` = `modifiedTime`;
`mimeType` = `text/markdown` for Markdown files, otherwise `text/plain` (Docs are exported as plain text);
`contentHash` = SHA-256 of `text`. A leading BOM is stripped and line endings normalised to `\n`. Nothing else
(owners, emails, permissions) is requested or kept.

## Pagination

The `cursor` is an opaque base64url JSON state (current folder, phase, Drive `pageToken`, pending folders). It is
strictly validated on decode, so a tampered cursor cannot inject query text. A call returns at most `limit` files
(default 50, max 100); folder-only steps with no documents are skipped inside one call. `nextCursor` is `null` when the
traversal ends.

## Errors, retry, limits

- 401, and 403 without a rate-limit reason -> `auth_failed`. 404 on the folder -> `not_found`.
- 429, 5xx and 403 with reason `rateLimitExceeded`/`userRateLimitExceeded`/`sharingRateLimitExceeded` are retried up to
  4 attempts total (500 ms doubling, max 30 s), honouring `Retry-After` (seconds or HTTP date). A `Retry-After`
  above 60 s, or exhausted attempts, surface `rate_limited` (with `retryAfterMs`) or `upstream_error`.
  `dailyLimitExceeded` is surfaced immediately as `rate_limited`.
- Per file, a 404 (deleted since listing) or a 403 such as `exportSizeLimitExceeded` (Docs export is capped at 10 MB)
  skips that file; files whose text exceeds 5 MB are also skipped.
- Folder tree limited to 1000 pending folders per cursor.
- Honours `ctx.signal` before every request and during backoff sleeps.

## Unverified

- Shared drives: `supportsAllDrives`/`includeItemsFromAllDrives` are set, but whether a parent-scoped query on a
  shared-drive folder also needs `corpora=allDrives` (or `driveId`) was not verified.
- The literal reason strings in 403 bodies follow the documented error guide; real bodies were not observed.
- Plain-text and Markdown files returned by `alt=media` are assumed UTF-8.
- Files with multiple parents or shortcuts (`application/vnd.google-apps.shortcut`) are not followed; a file reachable
  from several folders may be emitted more than once with `includeSubfolders`.
- `modifiedTime >= '<RFC 3339>'` is documented in the search guide; the millisecond format emitted by
  `toISOString()` is assumed to be accepted.
- Fixtures are hand-written to match the documented response shape, not recorded from a live account.
