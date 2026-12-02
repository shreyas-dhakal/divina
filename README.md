# Divina

[![CI](https://github.com/shreyas-dhakal/divina/actions/workflows/ci.yml/badge.svg)](https://github.com/shreyas-dhakal/divina/actions/workflows/ci.yml)

Divina checks every code change against what your company has promised its customers and regulators, before it merges.

> **Status: early (v0).** The `PROMISES.md` format and anchor syntax are implemented, but expect additive changes until the format is declared stable. **Nothing is published to npm yet**: today you build from source (see the [quick start](docs/quickstart.md)).

| Works today | Planned, not built |
| --- | --- |
| `PROMISES.md` format, parser and validator | Hosted server (`RemoteStore`) for keeping promises outside the repo |
| Deterministic detector (files, symbols, keys, literals) | Importers (contracts, terms, tickets into promises) |
| `divina` CLI: `init`, `validate`, `list`, `check` | npm releases of `@divina/*` |
| MCP server with five tools, local `PROMISES.md` | |
| Agent skill and setup for Claude Code, Codex, Cursor | |
| GitHub Action that comments on PRs | |

## What it is

Coding agents now write much of the code, and review tools check whether that code is well built. Nothing checks whether it keeps the company's promises: contract terms, refund windows, SLAs, data-retention rules, commitments made on sales calls. The pull request shows only a diff, so engineers, and now coding agents, make business decisions blind.

A concrete case: a ticket says "change the refund window to 14 days". The code matches the ticket and every existing check passes, but the change breaks section 4.2 of the terms of service.

Divina is an open-source promise format and local checker that plugs into any coding agent. Code review checks the code; Divina checks the customer.

## How it works

The check sits between the coding agent and the merge.

- **Before the code.** The agent asks which promises apply to the files it is about to edit (over MCP).
- **After the code.** A deterministic detector matches the change against each promise's anchors (file globs, symbols, config keys, literal values) and reports which promises the change touches, and why.
- **Agent fix or human decision.** If the code breaks a promise, the agent fixes it. If the promise itself conflicts with a new decision, the agent does not "fix" it: it stops, names the owner and escalates.
- **In CI.** A GitHub Action runs the detector on the PR and comments with the touched promises, reasons, sources and owners.

Principles:

- **No LLM inside Divina.** The coding agent does the judging. Divina supplies promises, a deterministic detector and instructions. No API keys, no model cost.
- **Flag by default.** Blocking is opt-in per promise (`enforce: true`).

## Architecture

```
coding agent ──MCP──> divina MCP server ──> PromiseStore ──┬─ LocalStore (PROMISES.md)
     ▲                       │                              └─ RemoteStore (hosted, later)
     │ skill: when/how       └──> detector (diff + anchors -> touched promises)
     └────────── CI action: runs detector, comments on the PR
```

See [docs/architecture.md](docs/architecture.md).

## Packages

| Path | Contents |
| --- | --- |
| [`packages/spec`](packages/spec/README.md) | Types, `PROMISES.md` parser, literal-anchor grammar |
| [`packages/core`](packages/core/README.md) | `PromiseStore`, `LocalStore`, diff parser, detector |
| [`packages/mcp`](packages/mcp/README.md) | MCP server (`divina-mcp`) |
| [`packages/cli`](packages/cli/README.md) | `divina init`, `validate`, `list`, `check` |
| [`skills/divina`](skills/divina/SKILL.md) | Agent skill: when to call the tools, fix vs escalate |
| [`action`](action/README.md) | GitHub Action: runs the detector, posts a flagging comment |

## Quick start

Full walk-through with real output: [docs/quickstart.md](docs/quickstart.md). In short:

```sh
git clone https://github.com/shreyas-dhakal/divina.git && cd divina && pnpm install && pnpm build   # works today
alias divina='node '"$PWD"'/packages/cli/dist/index.js'     # once published: npx @divina/cli
```

Then, in your own repository:

```sh
divina init                       # creates PROMISES.md
# add a promise (see examples/PROMISES.md), then:
divina validate                   # PROMISES.md: 1 promise, valid.
divina check                      # promises your uncommitted changes touch, and why
claude mcp add divina -- node /path/to/divina/packages/mcp/dist/bin.js   # once published: npx -y @divina/mcp
```

Install the skill and the GitHub Action as described in the [quick start](docs/quickstart.md) and [agent setup](docs/agents/README.md).

## Docs

- [Quick start](docs/quickstart.md)
- [PROMISES.md format and anchors](docs/promises-format.md), with a [sample file](examples/PROMISES.md)
- [Agent setup: Claude Code, Codex, Cursor](docs/agents/README.md)
- [Architecture](docs/architecture.md)
- [PLAN.md](PLAN.md), [CONTRIBUTING.md](CONTRIBUTING.md)

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

See [LICENSE](LICENSE).
