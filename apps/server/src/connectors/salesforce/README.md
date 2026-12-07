# Salesforce

The Salesforce connector reads CRM records into Divina's account directory using REST API v60.0. It uses the Salesforce record `Id` as `externalRef` and `SystemModstamp` as `updatedAt`.

## Scope and permissions

Supply an OAuth access token with the Salesforce `api` scope (Manage user data via APIs). The org must support API access, and the token's user needs **API Enabled**, **Read** on the configured object, and read access to the selected fields and records. The connector uses the supplied token as a Bearer credential. The connection check runs a query limited to one row using the configured object and fields.

## Config

| Key | Value |
| --- | --- |
| `instanceHost` | Required. A single My Domain label followed by `.my.salesforce.com`, for example `example-team.my.salesforce.com`. The exact HTTPS origin is also accepted. Both forms use HTTPS. |
| `object` | SOQL object API name, default `Account`. The object must support a query on `Id`, `SystemModstamp`, the mapped fields, and `Name` when display names are enabled. |
| `attributeMap` | Field API names mapped to unique Divina attribute keys. Defaults to an empty map. Map only fields needed for scope matching. Strings, finite numbers, and booleans become strings. Nulls, missing values, and compound values are skipped. |
| `opaque` | Boolean, default `true`. Set to `false` to fetch `Name` as `displayName`. Keep identifying fields out of `attributeMap` when using opaque mode. |

Object and field identifiers use letters, digits, and underscores and start with a letter or underscore. Relationship paths are outside this config's field syntax. Attribute keys may additionally contain dots and hyphens and are capped at 64 characters.

## Limits and pagination

The initial request uses `GET /services/data/v60.0/query?q=SOQL`. It follows relative `nextRecordsUrl` paths on the configured host and rejects redirects. The `Sforce-Query-Options` batch-size hint is bounded to 200–2,000 records and Salesforce may return a different batch size. Divina pages are capped at 2,000 records and honor smaller requested limits. Oversized batches resume using the query locator's documented offset. If the first Salesforce batch completes the query and supplies no locator, the connector resumes with an ordered query after the last consumed `Id`. This second query reflects current source data. Salesforce query locators can expire after two days.

For incremental reads, the connector queries `SystemModstamp >=` a UTC SOQL datetime at second precision. It applies the original millisecond cutoff to returned records. Salesforce changes before that cutoff can produce an empty Divina page with a continuation cursor.

HTTP 429 and 5xx get up to two retries with exponential backoff starting at 250 ms, or a valid `Retry-After`. A requested wait over 30 seconds is surfaced to the caller with the retry delay. HTTP 401 and 403 surface as `auth_failed`.

## API docs

- [REST Query](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-query)
- [Query Options Header](https://developer.salesforce.com/docs/platform/api-rest/guide/headers-queryoptions.html)
- [REST query locator offsets and lifetime](https://developer.salesforce.com/blogs/2022/12/processing-large-amounts-of-data-with-apis-part-1-of-2)
- [SOQL date formats](https://developer.salesforce.com/docs/atlas.en-us.soql_sosl.meta/soql_sosl%20%20/sforce_api_calls_soql_select_dateformats.htm)
- [SOQL comparison operators](https://developer.salesforce.com/docs/platform/salesforce-soql-sosl/guide/sforce-api-calls-soql-select-comparisonoperators.html)
- [OAuth scopes](https://help.salesforce.com/s/articleView?id=remoteaccess_oauth_tokens_scopes.htm&language=en_US&type=5)
- [Supported editions and required permissions](https://developer.salesforce.com/docs/platform/api-rest/guide/intro-rest-compatible-editions.html)

## Unverified

- Live token acceptance, object and field permissions, and production response behavior were exercised only through fixture-based tests. Custom object availability depends on the org.
- Locator offset changes and the small-page fallback using `Id >` were exercised with fake fetch against REST v60.0 response shapes. They have not been validated against a live org.
