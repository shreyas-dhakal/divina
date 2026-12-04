# Using Divina with coding agents

Three steps for every agent: register `divina-mcp` from npm, install the skill, and add the instruction line below. You need Node.js 20 or newer; there is no checkout or build step.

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

## Install the skill from npm

The skill (`SKILL.md`) is **not** in the npm packages, so an npm-only setup has no checkout to copy it from. Download it from the GitHub repository into your agent's skills directory (run from the project you want Divina to check). Claude Code:

```sh
mkdir -p .claude/skills/divina
curl -fsSL -o .claude/skills/divina/SKILL.md https://raw.githubusercontent.com/shreyas-dhakal/divina/main/skills/divina/SKILL.md
```

The Codex and Cursor commands below use the same URL. I checked that this URL returns HTTP 200 for an unauthenticated request (the repository is public) and that the body is byte-identical to `skills/divina/SKILL.md` in the repo. It tracks `main`, so it can change after you download it; to freeze a version, replace `main` with a commit SHA.

## Pin the version

Use `npx -y @getdivina/mcp@0.1.0` in every config below. An unpinned `npx -y @getdivina/mcp` resolves the latest release whenever the npx cache is cold, so a release can change your agent's tools without any change on your side. Bump the number on purpose.

Instruction line (put in AGENTS.md or CLAUDE.md):

```md
Check Divina promises before and after changes: call promises_for_files before editing and promises_for_diff after; if a promise conflicts with the task, stop and ask the owner.
```

## Claude Code

```sh
claude mcp add divina -- npx -y @getdivina/mcp@0.1.0
# another promises file and scan root: claude mcp add divina -e DIVINA_PROMISES=docs/PROMISES.md -e DIVINA_ROOT=. -- npx -y @getdivina/mcp@0.1.0
mkdir -p .claude/skills/divina
curl -fsSL -o .claude/skills/divina/SKILL.md https://raw.githubusercontent.com/shreyas-dhakal/divina/main/skills/divina/SKILL.md
echo '- Check Divina promises before and after changes (see the divina skill).' >> CLAUDE.md
```

The `claude mcp add` form with `-e` was run and wrote the expected `.mcp.json` entry (`command: npx`, `args: ["-y", "@getdivina/mcp@0.1.0"]`).

## Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.divina]
command = "npx"
args = ["-y", "@getdivina/mcp@0.1.0"]
# optional: env = { DIVINA_PROMISES = "/absolute/path/to/project/PROMISES.md", DIVINA_ROOT = "/absolute/path/to/project" }
```

```sh
mkdir -p .agents/skills/divina
curl -fsSL -o .agents/skills/divina/SKILL.md https://raw.githubusercontent.com/shreyas-dhakal/divina/main/skills/divina/SKILL.md
echo '- Check Divina promises before and after changes (see the divina skill).' >> AGENTS.md
```

## Cursor

`.cursor/mcp.json`:

```json
{ "mcpServers": { "divina": { "command": "npx", "args": ["-y", "@getdivina/mcp@0.1.0"], "env": { "DIVINA_PROMISES": "PROMISES.md" } } } }
```

Cursor has no skill loader: make the skill a rule.

```sh
mkdir -p .cursor/rules
curl -fsSL https://raw.githubusercontent.com/shreyas-dhakal/divina/main/skills/divina/SKILL.md \
  | { printf -- '---\ndescription: Check Divina promises when editing code or billing/pricing/retention/SLA/terms\nalwaysApply: true\n---\n'; sed '1,/^---$/{/^---$/!d;}' | sed '1d'; } > .cursor/rules/divina.mdc
echo '- Check Divina promises before and after changes.' >> AGENTS.md
```

## What was and was not verified

The published `@getdivina/mcp@0.1.0` completed a stdio MCP handshake and listed the five tools above, both through `npx -y @getdivina/mcp@0.1.0` and as the installed `divina-mcp` binary. The Codex and Cursor snippets use the same command but were not run inside those clients, and Claude Code's live connection check was not completed (it was waiting for project-config approval). To run from a checkout instead, see [develop from source](../quickstart.md#contributing-develop-from-source); the config then uses `command = "node"` with the path to `packages/mcp/dist/bin.js`.
