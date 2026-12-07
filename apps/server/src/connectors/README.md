# Connectors

A connector pulls records from an external system. The contract is in [types.ts](types.ts).

Each connector lives in `apps/server/src/connectors/<id>/` with `index.ts` (default export: the connector) and
tests in `apps/server/test/connectors/<id>.test.ts` that use recorded fixtures and an injected `fetch`. Add a short
`apps/server/src/connectors/<id>/README.md` with the required scopes, config keys and limits.

Registration in a shared registry is done by the maintainer after the connector branches merge, so connector
branches do not edit shared files.
