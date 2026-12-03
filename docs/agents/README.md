# Using Divina with coding agents

Three steps for every agent: register the MCP server `@divina/mcp`, install the skill from `skills/divina/`, add one line to the agent's instructions file.

MCP tools: `list_promises`, `explain_promise`, `promises_for_files`, `promises_for_diff`, `suggest_anchors`.

The server reads `PROMISES.md` from its working directory. To use another path, set the `DIVINA_PROMISES` environment variable in the server config (examples below). To read a hosted project instead, set `DIVINA_STORE=remote`, `DIVINA_URL`, `DIVINA_ORG`, `DIVINA_PROJECT` and `DIVINA_TOKEN`; a token alone never switches the store. Every tool result carries a `source` field (`local:PROMISES.md` or `remote:acme/web-app`) saying which store answered. Details: [packages/mcp/README.md](../../packages/mcp/README.md). Format: [promises-format.md](../promises-format.md).

## Anchors

A promise only matches a diff through its anchors. Call `suggest_anchors` with the promise ID and review the ranked candidates, cited code lines and warnings. Set `DIVINA_ROOT` in the MCP config if the server starts outside the project, or pass `root` in the tool call. Run `divina anchors apply <id> --root <project>` to regenerate and preview the merge into the local `PROMISES.md`. Review the diff before approving it. The human sets `confirmed: true` after reviewing the resulting anchors.

When reviewing suggestions:

- prefer `files` plus `symbols` or `keys` (`promises_for_files` only looks at `files`);
- constrain numeric literals with `near` and `in`, e.g. `30 near refund|window in src/billing/**`, because a bare `30` flags unrelated changes;
- add `ignore` for tests and fixtures.

Literal grammar and the rest: [Anchors](../promises-format.md#anchors).

## Not published yet

`@divina/mcp` is not on npm yet. Until it is, every `npx -y @divina/mcp` below becomes `node /path/to/divina/packages/mcp/dist/bin.js` after `pnpm install && pnpm build` in a checkout. See the [quick start](../quickstart.md).

Instruction line (put in AGENTS.md or CLAUDE.md):

```md
Check Divina promises before and after changes: call promises_for_files before editing and promises_for_diff after; if a promise conflicts with the task, stop and ask the owner.
```

## Claude Code

```sh
claude mcp add divina -- npx -y @divina/mcp
# another promises file: claude mcp add divina -e DIVINA_PROMISES=docs/PROMISES.md -- npx -y @divina/mcp
mkdir -p .claude/skills && cp -r skills/divina .claude/skills/divina
echo '- Check Divina promises before and after changes (see the divina skill).' >> CLAUDE.md
```

## Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.divina]
command = "npx"
args = ["-y", "@divina/mcp"]
# optional: env = { DIVINA_PROMISES = "docs/PROMISES.md" }
```

```sh
mkdir -p .agents/skills && cp -r skills/divina .agents/skills/divina
echo '- Check Divina promises before and after changes (see the divina skill).' >> AGENTS.md
```

## Cursor

`.cursor/mcp.json`:

```json
{ "mcpServers": { "divina": { "command": "npx", "args": ["-y", "@divina/mcp"], "env": { "DIVINA_PROMISES": "PROMISES.md" } } } }
```

Cursor has no skill loader: make the skill a rule.

```sh
mkdir -p .cursor/rules
{ printf -- '---\ndescription: Check Divina promises when editing code or billing/pricing/retention/SLA/terms\nalwaysApply: true\n---\n'; sed '1,/^---$/{/^---$/!d;}' skills/divina/SKILL.md | sed '1d'; } > .cursor/rules/divina.mdc
echo '- Check Divina promises before and after changes.' >> AGENTS.md
```
