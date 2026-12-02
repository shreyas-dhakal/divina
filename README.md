# Divina

[![CI](https://github.com/shreyas-dhakal/divina/actions/workflows/ci.yml/badge.svg)](https://github.com/shreyas-dhakal/divina/actions/workflows/ci.yml)

Divina checks every code change against what your company has promised its customers and regulators, before it merges.

> **Status: early.** The `PROMISES.md` format is still being designed. Package APIs, the promise shape and anchor syntax may change.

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
| [`packages/spec`](packages/spec) | Schema, parser, validator for `PROMISES.md` |
| [`packages/core`](packages/core) | `PromiseStore` interface, `LocalStore`, detector |
| [`packages/mcp`](packages/mcp) | MCP server |
| [`packages/cli`](packages/cli) | `divina init`, `divina check`, `divina validate` |
| `skills/divina` | Agent skill: when to call the tools, fix vs escalate |
| [`action`](action) | GitHub Action: runs the detector, posts a flagging comment |

## Quick start

Each piece documents its own setup; follow the links rather than this page.

- **CLI:** see [`packages/cli/README.md`](packages/cli/README.md)
- **MCP server:** see [`packages/mcp/README.md`](packages/mcp/README.md)
- **Agent skill:** see [`skills/divina/README.md`](skills/divina/README.md)
- **GitHub Action:** see [`action/README.md`](action/README.md)

These READMEs are being written and may not exist yet.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

See [LICENSE](LICENSE).
