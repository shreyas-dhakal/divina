# Freshdesk connector

Pulls Freshdesk tickets into Divina as advisory evidence.

## Credentials and permissions

Supply a Freshdesk agent's API key through the connector credential store. The connector uses HTTP Basic authentication with the key as the username and `X` as the password. Give the agent read access to the tickets Divina should ingest. The API key inherits the agent's ticket visibility. Freshdesk documents `freshdesk.tickets.view_all` as the OAuth scope for this endpoint. This connector uses an API key.

## Configuration

- `subdomain` is the tenant name in `https://<subdomain>.freshdesk.com`. Use a single 1–63 character DNS label containing letters, digits, and internal hyphens.
- `tags` is an optional array of exact, case-sensitive Freshdesk tag names. A ticket qualifies if any of its tags match. Omit the key to include all tags and untagged tickets. An empty array matches zero tickets.

## Requests and limits

- The credential check requests one record from `GET /api/v2/tickets`. Syncs add `include=description` and use Freshdesk's plain-text `description_text` as the first message, with an empty body when the field is absent. The connector uses the numeric `requester_id` as the requester reference when present and skips spam and deleted records.
- Freshdesk defaults to tickets created in the last 30 days. Supply `since` to send an ISO 8601 `updated_since` filter. Freshdesk caps the ticket list at 300 pages per query.
- Pages default to 30 records with a maximum of 100. Keep `since` and `limit` consistent while following cursors. Filtering can yield an empty page with a continuation cursor.
- Freshdesk charges two additional API credits for the description embed. The connector makes up to three attempts on HTTP 429 or 5xx and honors `Retry-After`. A delay over 30 seconds is returned to the caller with the error.

API reference for [authentication, rate limits, pagination, and List All Tickets](https://developers.freshdesk.com/api/).

## Unverified

- Tests use recorded-style fixtures. Tenant-specific agent visibility, availability of tags and embedded descriptions across account types, and the agent ticket deep link (`/a/tickets/{id}`) have not been verified against a live tenant.
