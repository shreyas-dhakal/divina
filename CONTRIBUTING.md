# Contributing to Divina

Thanks for helping. Divina is early: the `PROMISES.md` format is v0 (implemented, but may still change additively), so expect some churn.

## Setup

Requirements: Node 20 or newer, pnpm 12 (the version in `packageManager` in `package.json`; Corepack picks it up).

```sh
corepack enable
pnpm install
```

## Repo layout

pnpm workspaces, TypeScript, ESM (NodeNext: relative imports need a `.js` extension), tests with vitest.

| Path | Contents |
| --- | --- |
| `packages/spec` | Promise types, schema, parser, validator |
| `packages/core` | `PromiseStore`, `LocalStore`, detector |
| `packages/mcp` | MCP server |
| `packages/cli` | `divina` CLI |
| `skills/divina` | Agent skill |
| `action/` | GitHub Action |
| `docs/` | Documentation: [quick start](docs/quickstart.md), [format](docs/promises-format.md), [agents](docs/agents/README.md), [architecture](docs/architecture.md) |

Background: [PLAN.md](PLAN.md) (how it is built) and `divina concept.md` (why).

## Commands

Run from the repo root:

```sh
pnpm build      # build every package
pnpm typecheck  # type-check every package
pnpm test       # run every package's tests
```

CI runs all three on Node 20 and 22 for every push and PR to `main`.

## Principles

- **No LLM inside Divina.** No model calls, no API keys. The coding agent judges; Divina supplies promises and a deterministic detector.
- **Detector decides relevance; the agent decides violation.** Keep the detector's output to "touched, and why".
- **Flag by default.** Blocking is opt-in per promise (`enforce: true`).
- **Never move a free feature into a paid tier.** Paid features touch a business system or involve a second person.
- **One interface, two backends.** Read promises through `PromiseStore` only.

## Pull requests

- Branch from `main`; keep PRs small and focused.
- `pnpm build && pnpm typecheck && pnpm test` must pass.
- Add or update tests; detector changes need fixtures with known touched and untouched diffs.
- Do not change the core contract types (`PromiseStore`, `Diff`, `Match`, `Detect`, `PromisesForFiles`, `ParseUnifiedDiff` in `packages/core/src/index.ts`) without discussing it first: the MCP server, CLI and action depend on them.
- Do not add behaviour that depends on a specific `PROMISES.md` syntax outside `packages/spec`.
- Describe what changed and why in the PR body.
