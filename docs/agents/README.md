# Using Divina with coding agents

Three steps for every agent: register the MCP server `divina-mcp`, install the skill from `skills/divina/`, add one line to the agent's instructions file.

MCP tools: `list_promises`, `explain_promise`, `promises_for_files`, `promises_for_diff`, `suggest_anchors`.

Instruction line (put in AGENTS.md or CLAUDE.md):

```md
Check Divina promises before and after changes: call promises_for_files before editing and promises_for_diff after; if a promise conflicts with the task, stop and ask the owner.
```

## Claude Code

```sh
claude mcp add divina -- npx -y divina-mcp
mkdir -p .claude/skills && cp -r skills/divina .claude/skills/divina
echo '- Check Divina promises before and after changes (see the divina skill).' >> CLAUDE.md
```

## Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.divina]
command = "npx"
args = ["-y", "divina-mcp"]
```

```sh
mkdir -p .agents/skills && cp -r skills/divina .agents/skills/divina
echo '- Check Divina promises before and after changes (see the divina skill).' >> AGENTS.md
```

## Cursor

`.cursor/mcp.json`:

```json
{ "mcpServers": { "divina": { "command": "npx", "args": ["-y", "divina-mcp"] } } }
```

Cursor has no skill loader: make the skill a rule.

```sh
mkdir -p .cursor/rules
{ printf -- '---\ndescription: Check Divina promises when editing code or billing/pricing/retention/SLA/terms\nalwaysApply: true\n---\n'; sed '1,/^---$/{/^---$/!d;}' skills/divina/SKILL.md | sed '1d'; } > .cursor/rules/divina.mdc
echo '- Check Divina promises before and after changes.' >> AGENTS.md
```

If the server is not published yet, replace `npx -y divina-mcp` with `node /path/to/divina/packages/mcp/dist/index.js`.
