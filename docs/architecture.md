# Architecture

```text
Developer machine / CI                              Hosted deployment
──────────────────────                              ─────────────────
Coding agent ──stdio MCP──┐
CLI ──────────────────────┼─┬─ PromiseStore ─┬─ LocalStore (PROMISES.md)
GitHub Action ────────────┘ │                └─ RemoteStore ─────┐
                            ├─ Detector (local diff + anchors)   │
                            └─ HostedClient (metadata and sync) ─┤
                                                                ▼
Web app (catalogue and token settings) ──── HTTPS ──────► Fastify /v1 API
                                                          ├─ PostgreSQL + RLS
                                                          ├─ Approval webhooks
                                                          └─ Document importer (optional model)
```

## Promise reads and hosted operations

[`PromiseStore`](../packages/core/README.md) has two methods, `list()` and `get(id)`. [`LocalStore`](../packages/core/README.md) reads `PROMISES.md` by default. [`RemoteStore`](../packages/remote-store/README.md) reads published promises and project anchors from the server and handles pagination, ETags and offline snapshots. The [format parser](../packages/spec/README.md) lives in spec.

The CLI, MCP server and Action select a store explicitly through shared configuration. The CLI and MCP accept `DIVINA_STORE=remote` or a `divina.json` in their working directory. The CLI also accepts flags. Store configuration resolves flags or Action inputs, then environment, then the config file, then defaults. See the [configuration reference](../packages/remote-store/README.md). A token alone leaves the local store selected.

[`HostedClient`](../packages/remote-store/README.md#hostedclient) handles hosted operations outside the store contract. The CLI uses it for sync and optional `check --report`. MCP uses it for impact, approval requests and statuses, and finding reports. The Action can report findings, add impact and linked approval state to comments, or open/update an export PR. Snapshot fallback applies to promise reads. Sync and hosted writes require a reachable server.

## Local detection and review

The detector matches changed files and lines against file, symbol, key and literal anchors. It returns the matched anchor, file path and changed line where applicable. A touch tells the coding agent or reviewer where to look for a possible violation. The [agent skill](../skills/divina/SKILL.md) calls `promises_for_files` before editing and `promises_for_diff` after editing. The agent checks the published terms and asks a human when the intended change conflicts with them.

The stdio MCP server registers `list_promises`, `explain_promise`, `promises_for_files`, `promises_for_diff` and `suggest_anchors` with either store. Remote mode adds `get_impact`, `request_decision`, `decision_status` and `report_finding`. `suggest_anchors` scans the local tree and returns evidence. The CLI's `anchors suggest` reads a local promise and `anchors apply` previews a local Markdown edit before applying it. A human reviews the result and sets `confirmed: true`. See the [tool schemas](../packages/mcp/README.md) and [CLI commands](../packages/cli/README.md).

## Repository and server

The server owns business fields and published promise membership. The repository owns anchors in the sync flow. `divina sync pull` merges a Markdown export with repository anchors and records the base in `.divina/sync.json`. `divina sync push` sends the repository file and its base. Known anchors can update server-side and business-field conflicts become `repo_edit` approvals. Initial publication uses the admin API or candidate confirmation. See the [sync endpoints](../apps/server/README.md#repository-sync).

The [Action](../action/README.md) checks a PR's diff using base-commit promises in the local workflow. A touched promise with `severity: block` and `enforce: true` fails the check by default. The workflow may set `fail-on-enforced: "false"`. Linked approval states are displayed as context. They currently leave that result unchanged. A separate scheduled or manual `mode: export-pr` opens or updates a single PR with merged promise changes.

The [server](../apps/server/README.md) scopes Postgres queries to the authenticated tenant and checks the token's project restrictions. The detector stays local. Finding reports contain selected detector metadata, and the shipped clients omit diffs and source excerpts. Impact returns counts or a link, subject to the project's privacy settings. The [web app](../apps/web/README.md) offers a read-only catalogue plus token management using interim API-token sign-in, which mints a server-side human session; operator writes (publish, import review, account import, token management) need that session, and API tokens keep the machine routes. The optional document importer is the only server path that uses a model. Candidates reach the detector after human confirmation. [Design and implementation status](hosted/design.md#status-vs-design)
