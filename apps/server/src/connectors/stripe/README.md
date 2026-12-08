# Stripe accounts connector

Stripe customers become Divina accounts keyed by their `cus_...` ID.

## Permissions

Create a restricted Stripe API key with **Read** access to **Customers** and **Subscriptions** for the subscription expansion. Store it as the connector's token. Requests use `Authorization: Bearer <restricted-key>` with API version `2024-06-20`. The connector uses HTTPS GET requests against the fixed `api.stripe.com` host. `check()` requests one customer with the same expansion.

## Config

| Key | Type and default | Behavior |
| --- | --- | --- |
| `opaque` | Boolean, `true` | Omits the Stripe customer name. Set to `false` to allow the customer name as `displayName`. The connector does not project email or address fields. |
| `attributeMap` | Object of string keys to string values, `{}` | Maps exact customer metadata keys, subscription plan or price nicknames, and price IDs to Divina attribute keys. |

```json
{
  "opaque": true,
  "attributeMap": {
    "market_segment": "segment",
    "Enterprise Annual": "plan",
    "price_Priority": "support"
  }
}
```

Metadata contributes its string value. A subscription match contributes the matching nickname or price ID. For repeated output keys, usable metadata values win first, followed by the first subscription match in Stripe response order. Within an item, the plan nickname, price nickname and price ID are considered in that order. Legacy plan IDs work as a fallback when a price ID is absent.

Map only business classification metadata and plan labels. The connector drops email-like values and, in opaque mode, recognizable copies of the customer's returned name or street lines. Arbitrary merchant metadata can contain personal data absent from those Stripe fields and cannot be classified reliably from the API response.

## Pagination and limits

- `GET /v1/customers` uses `expand[]=data.subscriptions`. The default page size is 10 and the allowed range is 1–100. When Stripe sets `has_more`, the last customer ID becomes the cursor for `starting_after`.
- `since` becomes `created[gte]` in Unix seconds, rounded up to the next whole second for a fractional cutoff. Stripe filters by creation time. To pick up changes to existing customers or subscriptions, run a full sync.
- Attributes come from the subscription and item lists included in Stripe's expansion. The connector does not make follow-up requests for additional nested pages.
- HTTP 429 and 5xx responses receive up to three retries with exponential backoff. For a `Retry-After` delay above 10 seconds, the connector surfaces the retryable error and delay to the caller instead of retrying early. HTTP 401 and 403 surface as `auth_failed`.

## Stripe API docs

- [List customers (2024-06-20)](https://docs.stripe.com/api/customers/list?api-version=2024-06-20)
- [Customer object and the includable subscriptions field (2024-06-20)](https://docs.stripe.com/api/customers/object?api-version=2024-06-20)
- [Subscription object and item list (2024-06-20)](https://docs.stripe.com/api/subscriptions/object?api-version=2024-06-20)
- [Expanding response properties in a list](https://docs.stripe.com/expand#lists)
- [API authentication](https://docs.stripe.com/api/authentication), [restricted API keys](https://docs.stripe.com/keys#create-restricted-api-key), and [rate limits](https://docs.stripe.com/rate-limits)

## Unverified

The exact minimum restricted-key permissions for `data.subscriptions` and the size of Stripe's nested expansion lists were not tested against a Stripe account. The tests use API-shaped fixtures and an injected fetch.
