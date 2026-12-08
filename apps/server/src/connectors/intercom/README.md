# Intercom connector

Imports Intercom conversations as advisory support tickets. Provide an Intercom app access token through the connector credentials. The app needs **Read conversations** (`read_conversations`). Intercom limits what the app can see to the installing teammate's conversation access. The connector sends `Authorization: Bearer …` and pins `Intercom-Version: 2.18` on every request.

| Config key | Values |
| --- | --- |
| `region` | Required. `us` uses `https://api.intercom.io`, `eu` uses `https://api.eu.intercom.io`, and `au` uses `https://api.au.intercom.io`. |
| `tags` | Optional array of case-sensitive tag names. A conversation qualifies if any listed name matches. Omit to include all conversations. An empty array includes none. |

`check` calls `GET /conversations?per_page=1` to verify conversation access. `list` searches using `POST /conversations/search` and an inclusive `updated_at` filter in Unix seconds. With no `since`, the search starts at the Unix epoch. Pages default to 20 conversations and are capped at 150. The next search sends `pages.next.starting_after` as `pagination.starting_after`. Tag filtering happens within each search page, so a page can be empty and still have a next cursor. Intercom's cursor is stateless and changes during pagination can affect which records appear on each page.

For each qualifying conversation, the connector calls `GET /conversations/{id}?display_as=plaintext&page=1&per_page=50`. Intercom converts HTML message bodies to plain text. For outbound conversations, the connector reads older parts first and stops at the first customer-authored reply. It advances parts pages when needed. Tickets retain the original subject, timestamp, conversation ID, tag names and first customer message with its opaque author ID when available. If there's no customer message or the message is redacted, the body is empty.

HTTP 429 and 5xx responses get up to three retries. The connector honors `Retry-After` and uses `X-RateLimit-Reset` on 429 when no usable `Retry-After` is supplied. A requested delay over ten seconds is returned to the caller as `retryAfterMs`.

## API documentation

- [Regional hosts and REST API overview](https://developers.intercom.com/docs/build-an-integration/learn-more/rest-apis)
- [OAuth scopes and teammate access](https://developers.intercom.com/docs/build-an-integration/learn-more/authentication/oauth-scopes)
- [List conversations](https://developers.intercom.com/docs/references/rest-api/api.intercom.io/conversations/listconversations)
- [Search conversations](https://developers.intercom.com/docs/references/rest-api/api.intercom.io/conversations/searchconversations)
- [Retrieve a conversation](https://developers.intercom.com/docs/references/rest-api/api.intercom.io/conversations/retrieveconversation)
- [Cursor pagination](https://developers.intercom.com/docs/build-an-integration/learn-more/rest-apis/pagination)
- [Rate limiting](https://developers.intercom.com/docs/references/rest-api/errors/rate-limiting)

## Unverified

Regional authentication and Intercom's rendered text across message channels still need verification in live workspaces. Tests use fixtures and injected fetch.
