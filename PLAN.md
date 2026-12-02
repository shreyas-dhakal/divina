# Divina: build plan

Divina checks every code change against what the company has promised its customers and regulators. See `divina concept.md` for the why. This file is the how.

Goal: a company. Start open source (format, detector, MCP server, skill), then host a server where companies keep their docs, policies and customer promises, and tie code to them.

## Principles

- **No LLM inside Divina.** The coding agent does the judging. Divina supplies promises, a deterministic detector and instructions. No API keys, no model cost in the open-source tier.
- **Detector decides relevance; the agent decides violation.** The detector says which promises a change touches, with a reason. The agent says whether one is broken.
- **One interface, two backends.** Everything reads promises through a `PromiseStore`. Free tier: local `PROMISES.md`. Paid tier: hosted server, same MCP tools. Switching is a config line, not a migration.
- **Flag, don't block, by default.** Blocking is opt-in per promise.
- **Never move a free feature into a paid tier.** Paid = touches a business system or involves a second person.

## Architecture

```
coding agent ──MCP──> divina MCP server ──> PromiseStore ──┬─ LocalStore (PROMISES.md)
     ▲                       │                              └─ RemoteStore (hosted, later)
     │ skill: when/how       └──> detector (diff + anchors -> touched promises)
     └────────── CI action: runs detector, comments on the PR
```

## Promise format (`PROMISES.md`)

Each promise has: `id`, `promise`, `value` (structured), `scope`, `source`, `severity` (`block` | `review` | `info`), `owner`, and **`anchors`**.

Anchors tie a promise to code: file globs, symbols, config keys, literal values/patterns. The detector matches diffs against them.

Anchor creation: the agent proposes anchors (MCP tool `suggest_anchors`) when a promise is added; a human confirms once. Confirmed anchors are marked as such in the file. Hand-written anchors stay supported.

## Packages (TypeScript, pnpm workspaces)

| Path | Contents |
| --- | --- |
| `packages/spec` | Schema, parser, validator for `PROMISES.md` |
| `packages/core` | `PromiseStore` interface, `LocalStore`, detector |
| `packages/mcp` | MCP server |
| `packages/cli` | `divina init`, `divina check`, `divina validate` |
| `skills/divina` | Agent skill: when to call the tools, fix vs escalate |
| `action/` | GitHub Action: runs detector, posts a flagging comment |

## MCP tools

- `list_promises`, `explain_promise`: read what exists, with sources.
- `promises_for_files`: before writing, what applies to the files I'm about to edit.
- `promises_for_diff`: after writing, which promises my change touches, and why.
- `suggest_anchors`: given a promise, propose anchors from the codebase for a human to confirm.

## Skill behaviour

1. Before editing, call `promises_for_files`.
2. After editing, call `promises_for_diff` on the change.
3. For each touched promise, judge whether the change breaks it.
4. Code is wrong: fix it. The promise itself conflicts with a new decision: stop, do not "fix", name the owner and escalate.
5. Cite the source of every claim.

## CI action

Runs the detector on the PR and posts a comment: touched promises, why, source, owner. Flag-only by default. A promise with `severity: block` and `enforce: true` fails the check until acknowledged. No model involved.

## Build order

1. **spec**: format, schema, parser, validator, a few realistic example files.
2. **core**: `PromiseStore`, `LocalStore`, detector. This is where anchor design is proven.
3. **mcp**: server over core.
4. **skill**: instructions for the agent.
5. **cli**: init, check, validate.
6. **action**: PR comment.
7. **tests**: detector fixtures with known touched/untouched diffs, tracked for false alarms.

Hosted server (later): `RemoteStore`, importers (contracts, CRM, support tools, Vanta, BuildBetter), account impact, approval routing, weekly report, audit trail.

## Open items

- Anchor syntax: exact fields and how literal values are matched in diffs.
- Handling promises that live outside code (config, flags, billing settings).
- Detector scale on large diffs and monorepos.
- Remote auth model for the hosted tier.
- Licence for the packages (currently the repo LICENSE) and whether the spec moves to a foundation later.
