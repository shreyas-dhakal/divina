# Using Divina with coding agents

Three steps for every agent: register `divina-mcp` from npm, install the skill (`divina skill install`, which also adds the instruction line), and optionally read the instruction line below. You need Node.js 20 or newer; there is no checkout or build step.

MCP tools: `list_promises`, `explain_promise`, `promises_for_files`, `promises_for_diff`, `suggest_anchors`. With a hosted store (`DIVINA_STORE=remote`) the server also registers `get_impact`, `request_decision`, `decision_status` and `report_finding`; with the local store you see exactly the five above.

The server reads `PROMISES.md` from its working directory. To use another path, set the `DIVINA_PROMISES` environment variable in the server config (examples below). To read a hosted project instead, set `DIVINA_STORE=remote`, `DIVINA_URL`, `DIVINA_ORG`, `DIVINA_PROJECT` and `DIVINA_TOKEN`; a token alone never switches the store. Every tool result carries a `source` field (`local:PROMISES.md` or `remote:acme/web-app`) saying which store answered. Details: [packages/mcp/README.md](../../packages/mcp/README.md). Format: [promises-format.md](../promises-format.md).

## Anchors

A promise only matches a diff through its anchors. Call `suggest_anchors` with the promise ID and review the ranked candidates, cited code lines and warnings. Set `DIVINA_ROOT` in the MCP config if the server starts outside the project, or pass `root` in the tool call. Run `divina anchors apply <id> --root <project>` to regenerate and preview the merge into the local `PROMISES.md`. Review the diff before approving it. The human sets `confirmed: true` after reviewing the resulting anchors.

When reviewing suggestions:

- prefer `files` plus `symbols` or `keys` (`promises_for_files` only looks at `files`);
- constrain numeric literals with `near` and `in`, e.g. `30 near refund|window in src/billing/**`, because a bare `30` flags unrelated changes;
- add `ignore` for tests and fixtures.

Literal grammar and the rest: [Anchors](../promises-format.md#anchors).

## When a task conflicts with a promise (hosted)

If the task itself contradicts a promise, the agent never edits the promise. It asks a human:

1. `get_impact { "promiseIds": ["refund-window-annual"] }` returns counts only, e.g. `accountsInScope: 42`, `accountsConflicting: 7`. A small count may be a string such as `"<5"`. Agents quote it as given. A project that hides counts returns a link for the human.
2. `request_decision { "promiseId": "refund-window-annual", "summary": "Cut the annual refund window from 30 to 14 days.", "requestedOutcome": "Approve the 14 day window", "prUrl": "https://github.com/acme/web/pull/12" }` returns `{ "approvalId": "...", "state": "pending", "next": "STOP. ..." }`. Text containing a diff or code block is refused before anything is sent.
3. The agent tells the human the approval ID and waits. When the human says to continue, it calls `decision_status { "approvalId": "..." }` for `state`, `deciderRole` and `decidedAt`, along with decision and exception fields. The result omits names and notes.

The token needs `impact:read`, `approvals:request` (and `findings:write` for `report_finding`). If the server is unreachable, the hosted tools return a "server unreachable" error. A timeout can leave the result unknown. Tool errors never contain the token or the server's response body.

## Install the skill

The skill is bundled in `@getdivina/cli` (**0.2.0 or newer**), so there is nothing to download. From the project you want Divina to check:

```sh
npx @getdivina/cli@0.2.0 skill install --agent claude     # or codex, cursor, all
```

It writes the skill where each agent looks for it (Claude Code: `.claude/skills/divina/`, Codex: `.agents/skills/divina/`, Cursor: a `.cursor/rules/divina.mdc` rule, since Cursor has no skill loader) and adds the one instruction line to `CLAUDE.md` or `AGENTS.md`. It never overwrites a file that differs from the bundled skill: it says so and exits 1 unless you pass `--force`. Running it twice changes nothing and does not repeat the instruction line. `--dry-run` previews, `--no-instruction` skips the instruction line, and `--user` installs Claude Code's skill in your home directory instead of the project. `divina skill print` shows the bundled text and `divina skill path` where it is.

## Pin the version

Use `npx -y @getdivina/mcp@0.1.1` (and `@getdivina/cli@0.2.0`) in every config below. An unpinned `npx -y @getdivina/mcp` resolves the latest release whenever the npx cache is cold, so a release can change your agent's tools without any change on your side. Bump the number on purpose.

Instruction line (put in AGENTS.md or CLAUDE.md):

```md
Check Divina promises before and after changes: call promises_for_files before editing and promises_for_diff after; if a promise conflicts with the task, stop and ask the owner.
```

## Claude Code

```sh
claude mcp add divina -- npx -y @getdivina/mcp@0.1.1
# another promises file and scan root: claude mcp add divina -e DIVINA_PROMISES=docs/PROMISES.md -e DIVINA_ROOT=. -- npx -y @getdivina/mcp@0.1.1
npx @getdivina/cli@0.2.0 skill install --agent claude
```

The `claude mcp add` form with `-e` was run and wrote the expected `.mcp.json` entry (`command: npx`, `args: ["-y", "@getdivina/mcp@0.1.0"]`).

## Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.divina]
command = "npx"
args = ["-y", "@getdivina/mcp@0.1.1"]
# optional: env = { DIVINA_PROMISES = "/absolute/path/to/project/PROMISES.md", DIVINA_ROOT = "/absolute/path/to/project" }
```

```sh
npx @getdivina/cli@0.2.0 skill install --agent codex
```

## Cursor

`.cursor/mcp.json`:

```json
{ "mcpServers": { "divina": { "command": "npx", "args": ["-y", "@getdivina/mcp@0.1.1"], "env": { "DIVINA_PROMISES": "PROMISES.md" } } } }
```

Cursor has no skill loader, so the skill is installed as an always-on rule (`.cursor/rules/divina.mdc`):

```sh
npx @getdivina/cli@0.2.0 skill install --agent cursor
```

## What was and was not verified

Verified on 2026-12-04 against the **live npm packages** (`@getdivina/cli@0.2.0`, `@getdivina/mcp@0.1.1`), installed into an empty directory with an empty cache and no credentials: `npm audit signatures` reported verified registry signatures and attestations. `npx @getdivina/cli@0.2.0 skill install --agent all` created the skill for Claude Code, Codex and Cursor, and the installed Claude skill is byte-identical to `skills/divina/SKILL.md` in the repository. A second run said `up to date` and left one instruction line in `AGENTS.md`. A differing file was skipped (exit 1) and kept, `--force` replaced it, `--dry-run` created no files, and a symbolic link was refused with the target untouched. `divina --version` printed `0.2.0`, and a stdio handshake with `divina-mcp` (the installed binary and `npx -y @getdivina/mcp@0.1.1`) reported `divina 0.1.1` and the five tools. `divina skill install` also has 15 automated tests.

The published `@getdivina/mcp@0.1.0` completed a stdio MCP handshake and listed the five tools above, both through `npx -y @getdivina/mcp@0.1.0` and as the installed `divina-mcp` binary. The Codex and Cursor snippets use the same command but were not run inside those clients, and Claude Code's live connection check was not completed (it was waiting for project-config approval). To run from a checkout instead, see [develop from source](../quickstart.md#contributing-develop-from-source); the config then uses `command = "node"` with the path to `packages/mcp/dist/bin.js`.
