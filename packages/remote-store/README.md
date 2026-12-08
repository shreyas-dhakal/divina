# @getdivina/remote-store

Read Divina promises through the same `PromiseStore` interface from a local file or a hosted project. Node.js 20 or later is required.

Published as [`@getdivina/remote-store`](https://www.npmjs.com/package/@getdivina/remote-store). Install: `npm install @getdivina/remote-store`. ESM only; it depends on `@getdivina/core` and `@getdivina/spec`, which npm installs for you.

Run this example from a directory containing `PROMISES.md`, such as the repository's `examples/` directory.

```js
import { createStore, resolveConfig } from "@getdivina/remote-store";

const store = createStore(resolveConfig(process.env, process.cwd()));
console.log((await store.list()).map(({ id }) => id));
```

To select a hosted project, set `DIVINA_STORE=remote` or add a `divina.json` file to the working directory.

```json
{
  "store": "remote",
  "local": { "path": "PROMISES.md" },
  "remote": {
    "url": "https://divina.example.com",
    "org": "acme",
    "project": "web-app"
  }
}
```

Supply a token with `promises:read` in `DIVINA_TOKEN` or the environment variable named by `remote.tokenEnv`. A token alone leaves the store local. Settings resolve in order from flags, environment, `divina.json`, then defaults. `DIVINA_PROMISES` sets the local file path. `DIVINA_URL`, `DIVINA_ORG`, and `DIVINA_PROJECT` override the hosted connection settings.

The client revalidates the collection and item ETags on reads. For a network failure or timeout, the default `remote.onUnavailable: "snapshot"` warns and uses the last complete cached list, then the exported local file if there is no usable cache. The cache defaults to `~/.cache/divina`. Set `remote.onUnavailable` to `"fail"` to propagate the network error directly.

In a Vitest suite, import `runStoreConformance` from `@getdivina/remote-store/conformance` (this subpath imports `vitest`, an optional peer dependency: install it yourself; importing without it fails with `ERR_MODULE_NOT_FOUND`). Pass a factory that returns a populated store for `"ready"` and one whose reads throw for `"unavailable"`.

## HostedClient

Use the same resolved remote configuration for findings, impact, approvals, sync and audit. With a project token that has `findings:write` and `impact:read`, report detector metadata and fetch the project's configured impact view.

```js
import { HostedClient, resolveConfig } from "@getdivina/remote-store";

const config = resolveConfig();
if (config.store !== "remote") throw new Error("Select the remote store");
const client = new HostedClient(config.remote);

const finding = await client.reportFinding({
  repo: "acme/web",
  prRef: "acme/web#12",
  via: "action",
  severity: "review",
  verdict: "Check the refund terms.",
  matches: [{
    promiseId: "refund-window-annual",
    reasons: [{ kind: "file", path: "src/refund.ts", anchor: "src/refund.ts" }],
  }],
}, { idempotencyKey: "build-12" });

const impact = await client.getImpact(finding.matches.map(({ promiseId }) => promiseId));
if (impact.mode === "counts") {
  for (const { id, accounts, conflicting } of impact.promises) {
    console.log(id, accounts.inScope, conflicting.count);
  }
} else {
  console.log(impact.url);
}
```

Send paths and configured anchors as metadata, or use `reasons: []` to omit both. The finding input has fields for detector metadata and a business verdict. The client builds the payload from those fields and drops any extra fields, including excerpts. Keep summaries and verdicts in business terms. The project can expose either counts or a relative link depending on its exposure setting. Counts are non-negative integers or suppressed strings such as `"<5"`. Render the value as returned. [Server impact policy](../../apps/server/README.md#impact-responses-and-privacy)

With `promises:read` and `sync:write`, import the exported file and preserve the base hash used for comparison. After editing the Markdown locally, pass the edited file with that same base hash.

```js
const { markdown, baseHash } = await client.exportPromises();
const result = await client.syncImport(markdown, baseHash);
if (result.status === "conflict") {
  console.log(result.items.filter(({ status }) => status === "conflict"));
}
```

A known stale base can return `stale: true` and a list of changed promises. A business edit that differs from the current server value creates a conflict item with an approval ID. An unknown base throws `HostedError` with status `409` and code `unknown_base_hash`.

### Methods and credentials

All routes below are relative to `/v1/orgs/{org}`. Project routes use the configured project slug. List methods return one page and accept a previous `nextCursor` where the server documents pagination. For current promises with cache and offline support, use `RemoteStore`.

| Method | Route | Required access | Result |
| --- | --- | --- | --- |
| `listPromises(filters?)` | `GET /projects/{project}/promises` | `promises:read` | Page of published promises with revision metadata |
| `getPromise(id)` | `GET /projects/{project}/promises/{id}` | `promises:read` | Published promise with `anchorRevision` |
| `publishPromise(record, options?)` | `POST /projects/{project}/promises` | Human session (`admin` or `editor`), passed as `token`; an API token gets `403 human_required` | Published promise |
| `replacePromise(record)` | `PUT /projects/{project}/promises/{id}` | Human session (`admin` or `editor`) | Revised promise |
| `exportPromises()` | `GET /projects/{project}/export` | `promises:read` | `{ markdown, baseHash }` |
| `syncImport(markdown, baseHash?, options?)` | `POST /projects/{project}/sync/import` | `sync:write` | Import status, current base and per-promise results |
| `putAnchors(id, anchors, revision, options?)` | `PUT /projects/{project}/promises/{id}/anchors` | `sync:write`, or a human session (`admin` or `editor`) | `{ id, anchors, revision }` |
| `reportFinding(request, options?)` | `POST /projects/{project}/findings` | `findings:write` | Stored finding, with impact when the token also has `impact:read` |
| `listFindings(filters?)` | `GET /projects/{project}/findings` | `findings:read` | Page of findings |
| `getFinding(id)` | `GET /projects/{project}/findings/{id}` | `findings:read` | Stored finding |
| `getImpact(promiseIds)` | `GET /projects/{project}/impact` | `impact:read` | Project counts or a link |
| `getOrgImpact(promiseIds)` | `GET /impact` | Org-wide `impact:read` | Org counts |
| `previewOrgImpact(request)` | `POST /impact` | Org-wide `impact:read` | Org counts with optional proposed values |
| `importAccounts(csv, options?)` | `POST /accounts/import` | Human session (`admin`) | `{ imported }` |
| `getExceptions({ prRef, promiseIds })` | `GET /projects/{project}/exceptions` | `promises:read` (the CI token has it) | `{ items }` in request order: `{ promiseId, active: true, approvalId, expiresAt, deciderRole }` or `{ promiseId, active: false }`. `prRef` is `owner/name#number`; 1 to 100 distinct ids. The reply is validated strictly and must answer exactly the ids asked, in order |
| `requestDecision(request, options?)` | `POST /approvals` | `approvals:request` | Approval status |
| `getDecisionStatus(id)` | `GET /approvals/{id}` | `approvals:request` or authorized human session | Approval status |
| `getDecisionDetail(id)` | `GET /approvals/{id}` | Authorized human session | Approval detail and decision history |
| `listDecisions(filters?)` | `GET /approvals` | Admin or approver session | Page of approvals. `kind: "all"` or `"repo_edit"` includes repository edits (omitted: promise changes and exceptions only) |
| `decide(id, input, options?)` | `POST /approvals/{id}/decision` | Authorized human session | Approval status |
| `withdrawDecision(id, options?)` | `POST /approvals/{id}/withdraw` | Original token with `approvals:request` | Approval status |
| `listApprovalRouting()` | `GET /projects/{project}/approval-routing` | Admin session | `{ items }` with owner mappings |
| `putApprovalRouting(input, options?)` | `PUT /projects/{project}/approval-routing` | Admin session | Owner mapping |
| `deleteApprovalRouting(owner, options?)` | `DELETE /projects/{project}/approval-routing` | Admin session | `{ owner }` |
| `setApprovalWebhookSecret(secret, options?)` | `PUT /projects/{project}/approval-routing/webhook-secret` | Admin session | `{ configured: true }` |
| `exportAudit()` | `GET /audit` | Admin session | Array of decoded audit events |
| `exportAuditCsv()` | `GET /audit?format=csv` | Admin session | CSV string |
| `verifyAudit()` | `GET /audit/verify` | Admin session | `{ valid }` |

For `putAnchors`, pass `null` to clear the anchors and the `anchorRevision` from `getPromise` as the precondition. Both sync writes accept `repoSha` and `confirmedBy` in their options. Org-wide tokens have no project restriction. For human operations, construct a client with the human session bearer as its `token`.

### Limits, retries and errors

Use HTTPS, or HTTP on loopback for development. Each attempt has a deadline that covers the response body. Override the default 10 seconds with `new HostedClient({ ...config.remote, timeoutMs: 5_000 })`. The client rejects oversized inputs using the server's limits and validates the response before returning it. Both audit export methods buffer the response.

Mutations that support replay use one generated idempotency key for all attempts. Pass `{ idempotencyKey }` to replay the same operation across calls, for example after restarting a job. The key must be 1 to 128 visible ASCII characters. Safe reads and replayable writes make up to three attempts on transport errors or HTTP 408, 429, 500, 502, 503 and 504. Backoff starts at 100 ms and doubles. If `Retry-After` requires more than five seconds, the client returns the error so the caller can schedule a later attempt. `replacePromise` makes one attempt because the server creates a revision on each accepted request.

`HostedError` has `status`, `code` and `message`. Status is zero for local validation, transport errors and timeouts. When supplied by the server, `retryAfterMs` gives the wait in milliseconds. An unknown sync base can include the server's current `baseHash`, and a stale anchor revision can include the current `anchorRevision`. An incompatible successful response throws with code `invalid_response`.

Approval details carry `kind`: `promise_change`, `exception` or `repo_edit` (the approval `divina sync push` prints for a business edit; its `prUrl` is `null`). A kind this client does not know decodes as `unknown` instead of failing.
