# End-to-end verification of the hosted loop

The hosted clients (HostedClient, MCP hosted tools, `divina sync`, `divina check --report`, the Action) were built against mocks. `e2e/` runs them against the **real** `apps/server` process, a real Postgres and the built binaries.

## Re-run it

```sh
pnpm install --frozen-lockfile && pnpm build
export DATABASE_URL="postgres://$(whoami)@localhost:5432/postgres"   # a login that can create databases and roles
e2e/run.sh                      # or: node e2e/run.mjs
E2E_WORKDIR=/some/dir e2e/run.sh   # keep the scratch repo, server.log and results.json
```

The harness creates a throwaway database and a non-owner runtime role (migrations plus `infra/scripts/runtime-grants.sql`), starts `apps/server/dist/main.js` as a separate process with its log captured, and mints tokens. It uses a project token with `promises:read, sync:write, findings:write, impact:read, approvals:request` (CI/agent), a project admin token, an org-wide admin token, and human `dvs_` sessions. It seeds `examples/PROMISES.md` through the admin API and builds a scratch git repo with the refund constant. All client traffic goes through a recording reverse proxy (so raw responses can be scanned). The GitHub API is a local stub that serves the PR diff and records comments and branch/PR calls. It is not part of `pnpm test` (it needs Postgres and about a minute). The baseline was **86/86 checks**, including three that assert known gaps. After the client work for exceptions and repo-edit approvals the harness runs **101/101 checks**: the known-gap checks now assert the fixed behaviour (scenarios 1b and 5g), and scenario 9 is new.

After the server changes, the unchanged harness passed **83/86 checks** on local PostgreSQL 18.4. The approval GET returned `200`, which the existing HostedClient cannot decode for `repo_edit`. The approval decision returned `409 approval_stale` because the harness had already revised that promise. Both checks still expected `404`. The committed Action bundle also differed from a fresh build by the approval snapshot decoder change. During address exhaustion, `/healthz` returned `200`. The Action continued to return `1` after a human granted an exception. All 147 server tests and the packaged migration test passed with real PostgreSQL.

## Baseline result table

| # | Scenario | Result | Evidence (from the run) |
|---|---|---|---|
| 1 | `divina sync` status/push/pull | **PASS** | anchors-only push → `refund-window-annual: updated`, exit 0, server anchors+anchor revision changed, project base hash unchanged, no approval created. Business edit → `conflict (promise) — approval <id>`, exit 1, server text unchanged, one `repo_edit` pending row. `pull` on a dirty file → exit 2; `pull --force` restores server value and keeps local anchors. Stale base → `Server base advanced to …`, `Changed on server: uptime-sla`, anchors applied, exit 0. Tampered base → exit 2 `unknown_base_hash`. Mixed edit (business + anchors) → conflict while anchors apply; unknown id reported, nothing created. Push with no saved base works. Read-only token → exit 2. |
| 1b | Conflict approval is actionable | **PASS** | The printed `repo-edit approval <id>` opens for a human (`kind: repo_edit`, `prUrl: null`, pending), `getDecisionStatus` (the MCP `decision_status` path) decodes it with the CI token, `listDecisions({kind:'repo_edit'})` lists it (the default list omits it). Approving after the promise was revised → `409 approval_stale`. A fresh conflict on a current base, approved by a human, applies the repo wording and `decision_status` says `approved`. |
| 2 | `check --report` stores no diff | **PASS** | `findings` + `finding_matches` rows dumped; columns hold only repo, ref, sha, severity, reasons (kind/path/anchor). No changed line, `diff --git`, `@@` or `refundWindowDays = 14/30` found. `--report` with a token lacking `findings:write` warns (exit 0); `--report-required` exits 2. |
| 3 | Accounts + impact | **PASS** | CSV import via `HostedClient.importAccounts` → `{imported:3}`. Default project is link-only. With counts on and 3 accounts: `{"inScope":"<5"},{"count":"<5"}` (raw body contains `"<5"`). With 9 accounts: exact `9`/`5`. A mixed form (`9` and `"<5"`) renders correctly. Finding snapshots stored while only 3 accounts existed hold no raw count below the floor. 57+ raw machine-token responses scanned for the 9 account names and 9 external refs and for `display_name/external_ref/contract_terms`: none. Machine approval responses carry no `impactCounts`/notes. No account-listing route exists (404). |
| 4 | MCP over stdio (SDK client) | **PASS** | Local mode: 5 tools. Remote: +`get_impact`, `request_decision`, `decision_status`, `report_finding`. `get_impact` returns `"accountsInScope": "<5"` verbatim. `request_decision` creates a pending `approvals` row; retrying with identical args returns the same approval (one row). `decision_status` pending → human decides through the session route → `approved` (note not returned). Agent token and org-admin machine token deciding → 403. A token without `impact:read` gets a fixed 403 message that names the scope and leaks no token/URL. |
| 5 | Action bundle | **PASS** | Committed `action/dist/index.cjs` is byte-identical to a fresh esbuild. Run as GitHub would (env + event payload + stub API): private repo comment shows `Affects &lt;5 accounts; &lt;5 with a conflicting contract term` (HTML-escaped `<5`, renders as `<5`), later exact counts; public repo hides counts; link-only shows the server link; one finding stored (`via=action`, `acme/web#12`, head sha) and idempotent across four re-runs; no diff text in any request body; enforced block → exit 1. With a `findings:read` token the Action finds the linked approval and prints `pending`, then the exception. `mode: export-pr` → creates `refs/heads/divina/promises-sync`, PUTs `PROMISES.md` only on that branch, opens one PR `head=divina/promises-sync base=main`, never writes `main`; the committed file takes server fields and keeps repo anchors; a matching main opens nothing. |
| 5g | Exception turns the check green | **PASS** | After a human grants an exception for this PR the Action exits 0 and the comment says `Exception approved by admin, expires …, approval <id>`. A token with only `promises:read` is enough. |
| 9 | Exceptions in the Action | **PASS** | (a) Exception for A greens A only; B without one still fails (exit 1); with both the check is green. (b) Revising B invalidates its exception (server inactive, Action fails for B only). (c) PR 13 has no exception; the Action asked for `prRef=acme/web#13` and only enforced ids. (e) An expired exception is inactive. (d) A 403 or a 500 on the lookup fails closed (exit 1, log and comment say why); clearing the fault turns the check green again. |
| 6 | Security spot checks | **PASS** | Headers (`nosniff`, `DENY`, `no-referrer`, CSP, `x-divina-format`) on 200/401/404/healthz. 1500 bad-token requests → `{401:775, 429:725}`, `Retry-After` set; DB transactions during the whole burst: 100 (not 1500), so 429s are served before DB work. SSRF guard refuses `https://localhost`, plain http, IPs in private ranges at configuration. Webhook secret stored as 61-byte AES-GCM ciphertext. The server queued and attempted a real delivery (`transport_error`: no reachable public receiver). `last_used_at` is recorded. |
| 7 | Secrets never logged | **PASS** | The server log (~1.6k lines) was grepped for every token, session bearer and the webhook secret (base64url, hex, and the encryption key): no hit. Also absent from CLI output and from every HTTP response body. |
| 8 | HostedClient contract sweep | **PASS** | Against the real server: list (pagination, filters), findings list/get, org impact, impact preview, `putAnchors` (+412 on stale), request/withdraw/reject, decision detail/list, routing put/list/delete, audit ndjson/csv and chain verification all decode without error. |

## Findings

These findings describe the baseline run. The status lines track the server fixes and remaining client work.

1. **Sync conflict approvals are a dead end (GAP, M2 stub).** `divina sync push` prints `approval <id>`, but `repo_edit` approvals are excluded from the approvals API (`getApproval` filters to `promise_change`/`exception`, the list too). The human route answers 404, the row has no expiry, and the repo's business edit can never be accepted through the API. The design lists this as "stubbed UI" for M2, but the CLI message reads as if the id were actionable.

   **Status:** Fixed in this PR for the server API. PostgreSQL tests cover human review, two distinct votes, stale revisions, expiry, replay, audit and tenant boundaries. List with `kind=repo_edit` or `kind=all`. The client now decodes `repo_edit` (kind, nullable `prUrl`, unknown future kinds kept as `unknown`), and `divina sync push` says what the printed id is and how to follow it (scenario 1b). Reimport pre-migration conflicts to capture the project and revision.

2. **An exception or approval does not turn the Action green (GAP).** Design section 5 says approve/exception turns an enforced check green on re-run. The Action only displays approval state (per its README) and still fails. I did not implement it: approvals are PR-level in the Action's lookup, not per promise or revision, so choosing the semantics weakens enforcement if wrong.

   **Status:** Fixed in this PR for server-side active exception lookup using `promises:read`. The Action now consumes it (`HostedClient.getExceptions`): an enforced promise with an active exception for exactly this PR does not fail the check, everything else still does, and a failed lookup fails closed (scenario 9). Ordinary `promise_change` approvals still only display in the comment; they do not turn a check green.

3. **Pre-auth limiter in the packaged deployment.** The per-address budget (900/min) also covers `/healthz`, and without `DIVINA_TRUST_PROXY` every client behind Caddy shares the proxy's address. `infra/compose/docker-compose.yml` sets neither `DIVINA_TRUST_PROXY` nor `DIVINA_WEBHOOK_ENCRYPTION_KEY` for the server, so in the bundle a single address bucket serves all users and webhook secret configuration returns 503. Observed locally (healthz returned 429 during the burst); the compose behaviour is from reading the config, not from running Docker.

   **Status:** Fixed in this PR for liveness probes. The Compose proxy and webhook configuration changes landed separately in #42. This run used local Postgres.

4. **Approval impact snapshots are unsuppressed.** `approvals.impact_counts` stores raw counts (`{"inScope":3,…}`), shown to humans and sent in webhook payloads, regardless of the project's exposure mode or floor. Machine tokens never see them. Consistent with the design (counts attached to approvals) but outside the README's floor statement. The client decoder for `impactCounts` accepts numbers only, so it would break if this were later suppressed.

   **Status:** Fixed in this PR for human responses and webhooks. Existing stored snapshots are filtered against current project settings, including for admins. The client decoder accepts suppressed counts. The Action bundle was regenerated with this change.

Minor: the README's first webhook paragraph still describes the superseded `sha256=` signature (the next-to-last paragraph supersedes it). The Action's approvals lookup needs `findings:read`, which the five-scope CI token does not have, so it warns and shows no approval state.

**Status:** Fixed in this PR for the signer documentation. The Action's legacy `findings:read` lookup remains as described above.

## Could not verify

- HSTS (only sent for https requests; harness is plain http).
- A real webhook HTTP delivery to a receiver: the SSRF guard forbids local targets. The signature was verified at function level with the real `WebhookNotifier` (injected resolver/transport): `t=<unix>,v1=<hex>`, HMAC-SHA256 over `t.deliveryId.body`. The server's own attempt was recorded as `transport_error`.
- Docker/compose behaviour (verified separately on 2026-12-04, see `infra/README.md#verified-on`), real GitHub (stub only), non-loopback TLS clients, the web app.
