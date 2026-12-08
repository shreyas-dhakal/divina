# Contributing to Divina

## Setup

Use Node.js 20 or newer and the pnpm 12 version pinned in [package.json](package.json). Install pnpm separately if your Node installation has no Corepack. Use PostgreSQL 16 or newer for the hosted server integration tests.

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
```

Run a dedicated local PostgreSQL instance and use a test operator account that can create databases and login roles. Each suite migrates a temporary database, connects the server as a restricted test role, and cleans up afterward. With a local instance that accepts your shell account over TCP:

```sh
DATABASE_URL=postgresql://localhost/postgres pnpm test
```

For password authentication the URL pattern is `postgresql://USER:PASSWORD@127.0.0.1:5432/postgres`. Use test credentials and keep them out of Git. To run just the server tests, use the same `DATABASE_URL` with `pnpm --filter @getdivina/server test`. Without the URL, database-backed tests skip locally. CI requires it and runs the workspace checks on Node 20 and 22 with a PostgreSQL 16 service. For actually running the API, the runtime `DATABASE_URL` uses the restricted login and `DATABASE_ADMIN_URL` is used by migrate/bootstrap. [Server setup](apps/server/README.md#run-locally)

If you use Docker for development Postgres, set a test password in your shell and start a disposable instance. The equivalent service configuration is in [CI](.github/workflows/ci.yml).

```sh
export POSTGRES_PASSWORD="$(openssl rand -hex 16)"
docker run --rm --name divina-test-postgres -p 127.0.0.1:5432:5432 -e POSTGRES_PASSWORD postgres:16
```

Use the generated password in the URL pattern with user `postgres` once the instance is ready. Omit this step if you already have a test Postgres running.

## Releasing

The open-source packages (`@getdivina/spec`, `core`, `remote-store`, `cli`, `mcp`) are published from the **Release npm packages** workflow (`.github/workflows/release.yml`). The server, importers and web app are private and never published. npm does not accept a version that already exists, so raise the version in the `package.json` of each package that changed. The release script skips any version that is already live (it checks with `npm view`), so a release stages only what changed and a re-run is safe.

1. Run the workflow from the Actions tab with `mode: stage`. It installs, builds, runs the full tests (with Postgres) and `pnpm smoke:pack`, then packs each package and runs `npm stage publish` with provenance, in dependency order. Nothing is live at this point: the versions are only staged.
2. A maintainer approves each staged version with 2FA, either on npmjs.com (your profile, Staged Packages) or with `npm stage list` and `npm stage approve <stage-id>`. Approve in dependency order: spec, core, remote-store, cli, mcp. The workflow run summary lists what was staged.
3. Check the result from an empty directory with no credentials: `npm install @getdivina/cli @getdivina/mcp`, then `npm audit signatures`.

`dry-run` (the default, on) runs the same install, build, tests and pack smoke test and then `npm stage publish --dry-run` for each package, so it validates the tarballs and the staging call but stages nothing. Untick it for a real release. `mode: publish` is the old direct `pnpm publish` path for a token with direct-publish access; npm is removing those tokens in January 2027, so use `stage`.

The workflow's `NPM_TOKEN` secret holds a stage-only token. Trusted publishing from GitHub Actions is a possible later replacement.

## Repository layout

The pnpm workspace uses TypeScript with NodeNext ESM and Vitest. Use `.js` extensions on relative ESM imports.

| Path | Purpose |
| --- | --- |
| `packages/spec`, `packages/core` | Format, parsing and validation, store contract, diff detection and suggestions |
| `packages/cli`, `packages/mcp`, `packages/remote-store` | CLI, stdio tools, store configuration and typed hosted HTTP client |
| `packages/evals`, `packages/importers` | Deterministic detector benchmark and server-only candidate extraction |
| `action/`, `skills/divina/` | GitHub Action and coding-agent instructions |
| `apps/server`, `apps/web`, `apps/site` | Hosted API and migrations, web catalogue and token settings, public site |
| `infra/`, `docs/` | Compose and runtime grants, reference docs and pilot materials |

## Developer Certificate of Origin (DCO)

The open-source core packages are MIT. `apps/server`, `packages/importers` and `apps/web` are AGPL-3.0-only. Outside contributions that change any of those three paths must be signed off under the [Developer Certificate of Origin 1.1](https://developercertificate.org/): by signing off you certify that you wrote the change or have the right to submit it under the licence of the files it touches.

Add a sign-off to every commit with `-s`:

```sh
git commit -s -m "Server: describe the change"
```

This appends `Signed-off-by: Your Name <you@example.com>`, which must match the commit author. To add it to existing commits, run `git rebase --signoff origin/main` and force-push your branch.

The **DCO** workflow (`.github/workflows/dco.yml`) checks every non-merge commit in a PR that touches those paths and fails if one lacks a matching sign-off. It is a plain script with no third-party app. PRs that touch only MIT packages, docs or CI are not checked, and bot PRs are skipped. There is no CLA: the DCO does not assign copyright or grant extra relicensing rights, and the project owner has not decided on either. Contributors keep their copyright.

## Tests and pull requests

- Attach an `error` listener immediately to **every** `pg.Pool` created in a server test, including control, owner, runtime and auxiliary pools. The test pattern is `pool.on("error", ignorePoolError)`. Idle clients can emit errors during teardown. Keep query failures observable, close pools before dropping the test database, and leave the pool-handler guard enabled. [Server test examples](apps/server/test/server.test.ts)
- Investigate flakes with the failing Node version and database setup. Fix lifecycle and ordering issues at the source. For noisy performance checks, preserve the size-ratio bound and document bounded retries or justified ceiling changes. The current adversarial parser and detector checks use a 10× input increase with a ratio below 30×, and allow up to three retries for timing noise. [Parser performance tests](packages/spec/test/perf-parse.test.ts)
- Add or update touched and untouched fixtures when detector behavior changes. Keep parsing rules inside spec. Preserve the core contracts `PromiseStore`, `Diff` and `Match`. The detector reports matches, and the agent or reviewer judges the change.
- Keep spec, core, MCP, CLI, Action and remote-store model-free. Models run only through server-side document import and require subsequent human confirmation. Keep local capabilities available and enforcement opt-in per promise.
- Run the full checks above before opening a PR and describe the changes and verification. When an Action change or bundled dependency changes the checked-in bundle, regenerate it with `pnpm --filter @getdivina/action build` after building workspace dependencies. Commit `action/dist/index.cjs` and update `action/dist/THIRD_PARTY_LICENSES.txt` when bundled dependencies change. [Action development](action/README.md#development)
