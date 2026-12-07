# HubSpot companies connector

Kind: `accounts`. Read-only. Pulls CRM companies into the Divina account directory.

## Credentials
A HubSpot **private app** access token, sent as `Authorization: Bearer <token>`.

Required scope: `crm.objects.companies.read`. Nothing else is needed (no contacts, deals or write scopes).

## Config keys
- `attributeMap` (object, default `{}`): HubSpot company property internal name -> Divina attribute key. Keys must match `^[a-z][a-z0-9_]{0,99}$`; values must be one of `plan`, `segment`, `region`; each attribute may be mapped once; max 20 entries.
- `opaque` (boolean, default `true`): when true, `displayName` is omitted. When false, the company `name` property is requested and emitted as `displayName`.

Unknown keys are rejected. The host is fixed to `https://api.hubapi.com` and is not configurable.

## Behaviour
- `externalRef` is the HubSpot company id. Empty or null property values are skipped. `updatedAt` comes from the object's `updatedAt`.
- Without `since`: `GET /crm/v3/objects/companies?limit&after&properties` (limit capped at 100).
- With `since`: `POST /crm/v3/objects/companies/search` with filter `hs_lastmodifieddate GTE <epoch ms>`, sorted ascending, limit capped at 200, `after` cursor in the body.
- Cursor is `paging.next.after`; `nextCursor` is null when absent.
- `check()`: `GET /crm/v3/objects/companies?limit=1`.
- 429 and 5xx: up to 3 retries, honouring `Retry-After` (seconds or HTTP date), else 500ms/1s/2s exponential, each wait capped at 30s. Then `rate_limited` / `upstream_error`. 401/403 -> `auth_failed`. Redirects are refused.

## Limits
Private apps are rate limited per app (burst limit per 10 seconds and a daily cap, depending on the account tier); the search endpoint has a separate, lower limit.

## API docs followed
- CRM Companies API: https://developers.hubspot.com/docs/api/crm/companies
- CRM Search API: https://developers.hubspot.com/docs/api/crm/search
- Private apps: https://developers.hubspot.com/docs/api/private-apps

## Unverified
- The search endpoint's documented cap of 10,000 total results per query: a very large `since` window may stop paginating past that; not handled or tested.
- Exact search rate limit and whether `Retry-After` is always sent on 429 (HubSpot may return a `policyName` body instead); we fall back to exponential backoff.
- Whether `hs_lastmodifieddate` is returned in `properties` on search without being requested; we rely on top-level `updatedAt`.
- Exact daily/burst limit numbers per tier.
