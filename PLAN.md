# Divina status and roadmap

Divina connects published customer and regulatory commitments to the code a developer or agent changes. The [product concept](divina%20concept.md) records the original hypotheses. The [hosted design appendix](docs/hosted/design.md#status-vs-design) tracks the implementation against the original milestones.

## Done

- **Local workflow:** spec, core, CLI, stdio MCP, agent skill and GitHub Action. The Markdown format is implemented and remains version 0. The detector matches anchors, explains touches and makes no model calls. A coding agent or reviewer judges whether a promise is broken. Enforcement is opt-in per promise through `severity: block` and `enforce: true`.
- **Hosted read and sync:** Fastify API with Postgres row-level security, hashed scoped tokens, admin publication, listing, export and repository sync. The existing `PromiseStore` contract supports both local and remote reads. `HostedClient` handles hosted-only operations. Free local features stay free.
- **Hosted workflows:** finding reporting, account CSV intake, counts-only impact, approval routing with human decision endpoints, signed webhook jobs and hash-chained audit export and verification. The document-import API proposes candidates and requires human confirmation before publishing them.
- **Frontend:** the web app reads the server catalogue and offers token settings with interim API-token sign-in. A local-file preview is available. The site builds a landing page and docs from the repo.
- **Tooling:** detector benchmark and fixture gates, importer eval harness, a manual npm release workflow that stages packages for maintainer approval, and a Compose deployment bundle.
- **Release 0.1.0:** `@getdivina/spec`, `core`, `remote-store`, `cli` and `mcp` are live on npm at 0.1.0, published through npm staged publishing with provenance: a maintainer approves each staged version with 2FA. `npm audit signatures` reports verified registry signatures and attestations. A clean-directory install and run was checked (see [quick start](docs/quickstart.md)). A placeholder `0.0.0-stage` version that npm created on the first stage also exists on each package and is not advertised. Remaining: a `divina skill install` command or bundling the skill in the CLI (needs a new release; the npm packages do not contain `SKILL.md`), and `serverInfo.version` in the MCP handshake reads `0.0.0` rather than the package version.

## Verified

- Published packages: from an empty directory with no npm credentials and an empty cache, `npm install @getdivina/cli @getdivina/mcp` works, `divina` runs `init`, `validate` and `check --fail-on-enforced` (exit 1 on an enforced promise), `divina-mcp` completes a stdio handshake listing exactly `explain_promise`, `list_promises`, `promises_for_diff`, `promises_for_files` and `suggest_anchors`, and the library examples in the spec, core and remote-store READMEs, plus the `createServer` export, were run against the installed packages. The `HostedClient` examples need a hosted server and were not run.
- Clean checkout install and build. Workspace build, typecheck and tests with real PostgreSQL 18.4 locally. CI uses PostgreSQL 16 and Node 20 and 22. The [server tests](apps/server/README.md#test-using-postgres) exercise tenant and project isolation, store conformance, sync conflicts, impact privacy, import confirmation, approvals, audit and security hardening.
- Disposable Git repo checked with the built CLI: init, validate, suggest/apply anchors, local check, enforced exit 1, then pull/status/push and finding reporting against the local hosted API. Both MCP tool lists were read over stdio. The built web app was exercised over HTTP against that API with a sealed session and in local preview.
- Webhook and document extraction automated tests use controlled transports or recorded model responses. [Detector benchmark](packages/evals/REPORT.md) scores synthetic fixtures.
- The [Compose k6 baseline](e2e/load/README.md#local-baseline) completed 483 timed requests on arm64 Colima with zero failures or dropped iterations. PostgreSQL had one requested webhook job per approval.
- Self-hosted backup, migration and rollback rehearsed in disposable arm64 Compose projects with synthetic data and retagged copies of the same local application images. [Rehearsal scope](infra/README.md#verified-on)

## Built, verification pending

| Item | Remaining evidence |
| --- | --- |
| Self-hosting | The Compose stack passed the checks in [infra/README.md](infra/README.md#verified-on) (arm64, localhost TLS). CI builds the server and web images on native amd64 and arm64 runners without publishing them. The [upgrade runbook](infra/README.md#upgrade) covers staging images, backup, migration and rollback. Remaining: deployment verification on amd64, an upgrade between distinct releases on a self-hosted installation, a public certificate and live webhook delivery. |
| Webhooks | Deliver to a live HTTPS receiver and verify signature, replay handling and retry behavior. |
| Deployment load testing | The [Compose k6 harness](e2e/load/README.md) exercises sync, promise reads, webhook enqueue and finding reports with synthetic data. Larger catalogues, sustained traffic and multiple tenants still need measurement. |
| Extraction | Evaluate with a real model on approved fixtures. Record per-source precision, recall, missed and unconverted clauses and run settings. The recorded-response harness tests the pipeline. [Importer evaluation](packages/importers/README.md#evaluation) |
| Extraction | Evaluate with a real model on approved fixtures. Record per-source precision, recall, missed and unconverted clauses and run settings. The recorded-response harness tests the pipeline. A budgeted runner (`eval:real`: approved-fixtures directory, hard token/cost cap, dry run, Markdown+JSON report) is built and tested with recorded responses only; it has not been run against a real model. [Importer evaluation](packages/importers/README.md#evaluation) |

## Open owner decisions

| Decision | What it determines |
| --- | --- |
| Contributor terms | The server licence is **decided: AGPL-3.0-only** for `apps/server`, `packages/importers` and `apps/web` (the open-source core stays MIT). **Proposed, pending owner confirmation: DCO** sign-off for outside contributions to the AGPL parts, implemented in [CONTRIBUTING.md](CONTRIBUTING.md#developer-certificate-of-origin-dco), the PR template and a DCO check workflow. No CLA is decided. A DCO does not give the right to relicense outside contributions, so the owner must still decide whether to keep the option to relicense or offer a commercial licence later (which would need a CLA). |
| npm authentication | **Decided for now.** The `getdivina` npm org exists and is owned by the project owner. The release workflow stages with a stage-only token, so nothing goes live without a 2FA approval. npm is removing direct-publish granular tokens in January 2027, so staging is the supported path. Still open: trusted publishing (OIDC from GitHub Actions) as a possible next step. It needs the package to exist first, which is now true. |
| First buyer | Use [pilot discovery](docs/gtm/discovery-interview.md) to learn whether engineering, product, compliance or customer success controls the first budget. |
| First source | Ask partners which commitments matter most. The starting hypothesis is public policies and contracts, with CSV account intake when needed. |
| Real-model eval | Choose the approved provider, model, fixtures and budget, and decide what document data may be sent. |
| Docker verification, remaining | Initial runtime checks ran on a local arm64 Colima VM. Still open: amd64 runtime checks, a release-to-release upgrade on a self-hosted installation, a public certificate and live webhook delivery. |
| Web screenshots and SSO | Decide which catalogue and token flows to capture with synthetic data. Choose the identity provider and the path from interim token sign-in to human sessions for operator writes. |

## Known debt and next work

- Sync baselines still store full project snapshots in the idempotency table. Markdown export writes them on a new base. Baselines expire after 90 days and the relevant replay keys after 30 days when maintenance is enabled. A dedicated baseline store and a large-project export strategy remain open. [Server hardening](apps/server/README.md#hardening)
- **F-05:** API tokens still perform operator writes. Publishing and import review require `admin` plus `promises:write`. Account import requires org-wide `admin`. Anchor replacement can use `sync:write` or `promises:write`. Token settings use an admin API credential. The interim web login seals a bearer in a cookie and has no dedicated sign-in limiter or login-form CSRF token. Move operator writes to human sessions as the identity flow matures. [Web sign-in](apps/web/README.md#sign-in-is-interim)
- **F-06:** The database owner can rewrite and re-chain audit history, including the checkpoint. External checkpoints or a keyed MAC kept outside Postgres are deferred. [Security review](docs/security/server-review.md#f-06-medium-owner-role-history-rewrite-is-undetectable)
- F-01 through F-04 and F-07 through F-13 have code mitigations. Residual work includes F-12's actual container run, live webhook delivery, and the review's unverified shared-promise mutation case across projects. F-11 still permits short redacted excerpt text on the raw endpoint. The shipped clients omit it. [Review statuses](docs/security/server-review.md) and [hardening](apps/server/README.md#hardening)
- Complete human UI flows for findings, approvals, sources and reports. The Action can display linked approval and exception states while its enforcement remains based on the promise. Weekly reporting, GitHub OIDC, account and support connectors, per-source visibility and a restart-safe extraction worker remain open.
