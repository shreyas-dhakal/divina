# Divina

[![CI](https://github.com/shreyas-dhakal/divina/actions/workflows/ci.yml/badge.svg)](https://github.com/shreyas-dhakal/divina/actions/workflows/ci.yml)

Divina flags code changes that touch commitments your company made to customers or regulators. For example, a change to a refund window can link the reviewer back to the applicable contract clause, with the matched code anchor and the promise owner.

| Status | What you can use |
| --- | --- |
| Works from npm and from source | The implemented [`PROMISES.md` format](docs/promises-format.md), deterministic detector, CLI, local stdio MCP server, agent skill, and GitHub Action. The five open-source packages are published on npm at 0.1.0 as `@getdivina/spec`, `core`, `remote-store`, `cli` and `mcp`, with provenance. From a clean directory with no npm credentials, `npm install @getdivina/cli @getdivina/mcp` works, the installed `divina` runs `init`, `validate` and `check --fail-on-enforced`, and `divina-mcp` completes a stdio handshake. The Action is used from this repository (`shreyas-dhakal/divina/action@main`), not from npm, and has not been run on real GitHub. The agent skill is not in the npm packages: [download it from GitHub](docs/agents/README.md#install-the-skill). The CLI, MCP server, and Action can also read promises from a configured hosted project. |
| Built and exercised locally | The Fastify/Postgres server serves and exports promises, syncs repository anchors, ingests findings and account CSV, computes counts-only impact, routes approvals and records a hash-chained audit trail. The web app reads the catalogue and manages tokens against the API using interim token sign-in that mints a server-side human session; operator writes require such a session. The site builds a landing page and docs. |
| Built and verified, with gaps | The [Compose bundle](infra/README.md) has been built and booted on a real Docker daemon (arm64): both images build, the one-shot migration runs, the API and web app are healthy, the proxy adds the expected security headers, a forged `X-Forwarded-For` is ignored, and backup then restore into a fresh volume preserves the data and the audit hash chain. **Not verified:** TLS with a real domain and public certificate, amd64 images, the upgrade procedure and live webhook delivery. A real-model extraction evaluation is also unverified. The hosted server has not been deployed anywhere. |
| Open work | No hosted deployment. The server, importers and web app are AGPL-3.0-only, private and not published to npm. SSO, GitHub OIDC token exchange, web views for findings, approvals, sources and reports, weekly reporting, and CRM and support-ticket connectors remain open. |

Before editing, the agent asks which promises apply to the files it will change. After editing, Divina's detector reports which promises the diff touches and why. The agent or reviewer judges whether the change breaks a promise. The CLI flags by default. The Action enforces a touched promise when it has both `severity: block` and `enforce: true`, unless enforcement is disabled for the workflow.

## Architecture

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

The detector runs on the developer's machine or CI runner. The clients send promise IDs and selected metadata when reporting to a hosted project. Diffs and changed source lines stay in the local check. The open-source core makes no model calls. The server's optional document importer proposes candidates for human confirmation. See the [architecture](docs/architecture.md) and [hosted design with implementation status](docs/hosted/design.md#status-vs-design).

## Quick start

With Node.js 20 or newer, in the Git repository you want to check:

```sh
npx @getdivina/cli init
npx @getdivina/cli validate
```

Add a promise and anchors, then run `npx @getdivina/cli check` after changing the anchored code. To give a coding agent the same promises, register the MCP server with `npx -y @getdivina/mcp@0.1.1` (pinning the version keeps the config reproducible), and install the agent skill with `npx @getdivina/cli@0.2.0 skill install --agent claude`. The [quick start](docs/quickstart.md) includes a reproducible example with real output, MCP setup, hosted sync and reporting, and the Action workflow. To work on Divina itself, see [develop from source](docs/quickstart.md#contributing-develop-from-source) and [CONTRIBUTING](CONTRIBUTING.md).

## Packages and apps

| Component | Contents |
| --- | --- |
| [Spec](packages/spec/README.md) (`@getdivina/spec`) | Promise types, Markdown and legacy JSON parsing, validation |
| [Core](packages/core/README.md) (`@getdivina/core`) | `PromiseStore`, `LocalStore`, diff parsing, detector and anchor suggestions |
| [CLI](packages/cli/README.md) (`@getdivina/cli`) | Init, validate, list, check, anchor suggest/apply, hosted sync and reporting |
| [MCP](packages/mcp/README.md) (`@getdivina/mcp`) | Stdio server with five common tools and four remote-only tools |
| [Remote store](packages/remote-store/README.md) (`@getdivina/remote-store`) | `RemoteStore`, store configuration and the separate `HostedClient` |
| [Importers](packages/importers/README.md) | Server-side document extraction, candidate validation and evaluation harness |
| [Evals](packages/evals/README.md) | Detector benchmark, [results](packages/evals/REPORT.md) and [known gaps](packages/evals/FINDINGS.md) |
| [Agent skill](skills/divina/SKILL.md) | When to use the tools and when to involve a human |
| [GitHub Action](action/README.md) | PR checks, hosted finding and approval metadata, export PRs |
| [Hosted server](apps/server/README.md) | Fastify API, Postgres migrations and runtime setup |
| [Web app](apps/web/README.md) | Promise catalogue, token settings, interim sign-in and local preview mode |
| [Site](apps/site/README.md) | Landing page and docs rendered from this repository |
| [Self-hosting](infra/README.md) | Docker Compose bundle, setup, backups and verification status |

## Documentation

- [Quick start](docs/quickstart.md), [format reference](docs/promises-format.md), [sample promises](examples/PROMISES.md), [agent setup](docs/agents/README.md), and [architecture](docs/architecture.md)
- [Hosted design and status](docs/hosted/design.md), [design-era schema](docs/hosted/schema.sql), and [security review](docs/security/server-review.md)
- [Pilot plan](docs/gtm/pilot-plan.md), [outreach](docs/gtm/outreach.md), [discovery interview](docs/gtm/discovery-interview.md), [metrics](docs/gtm/metrics.md), and [data handling](docs/gtm/data-handling.md)
- [Roadmap](PLAN.md), [contributing](CONTRIBUTING.md), and [product concept](divina%20concept.md)

**Licensing.** The open-source core (spec, core, mcp, cli, remote-store) is MIT: see the [repository licence](LICENSE). The hosted server (`apps/server`), the importers (`packages/importers`) and the web app (`apps/web`) are **AGPL-3.0-only**: each has its own `LICENSE` file. Anything else (the Action, site, infra, evals, docs) follows the root MIT licence unless its directory has a `LICENSE` of its own. The server packages stay private and are not published to npm. Contribution terms (a CLA or DCO) are not set up yet.
