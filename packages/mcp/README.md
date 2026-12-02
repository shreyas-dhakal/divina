# Divina MCP server

Divina gives coding agents the commitments that apply to the files they plan to edit or the changes they are reviewing. The agent uses the match reasons and sources to judge whether a change breaks a promise. The server runs locally over stdio and makes no model calls.

## Build and configure

From the Divina checkout, run these commands with Node.js 20 or newer.

```sh
pnpm install
pnpm --filter @divina/mcp... build
```

The package also exposes the `divina-mcp` executable when installed. The examples below run the built entry point from a checkout. Replace both absolute paths with your own. Set `DIVINA_PROMISES` to the local promise file for the project. If you omit it, core's default is `.divina/promises.json`, relative to the server's working directory. See the [local store](../core/src/local-store.ts) for the provisional store details.

### Claude Code and Cursor

Add this entry to `.mcp.json` in the Claude Code project root or `.cursor/mcp.json` for a Cursor project. [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp) · [Cursor MCP configuration](https://cursor.com/docs/mcp)

```json
{
  "mcpServers": {
    "divina": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/divina/packages/mcp/dist/bin.js"],
      "env": {
        "DIVINA_PROMISES": "/absolute/path/to/project/.divina/promises.json"
      }
    }
  }
}
```

### Codex

Add this entry to `~/.codex/config.toml`. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

```toml
[mcp_servers.divina]
command = "node"
args = ["/absolute/path/to/divina/packages/mcp/dist/bin.js"]

[mcp_servers.divina.env]
DIVINA_PROMISES = "/absolute/path/to/project/.divina/promises.json"
```

## Tools

| Tool | When to use it | Result |
| --- | --- | --- |
| `list_promises` | Look up recorded commitments or find an ID. | Promise summaries with ID, statement, severity, source, and owner if set. |
| `explain_promise { id }` | Check the source, scope, or exact terms of a known promise. | The complete promise record, including any structured value and anchors. |
| `promises_for_files { paths }` | Before editing, pass the repository-relative paths you plan to change. | Relevant promises with match reasons. |
| `promises_for_diff { diff }` | After editing or during review, pass a unified diff such as the output of `git diff`. | Touched promises with match reasons, severity, source, and owner if set. |
| `suggest_anchors { id }` | A new or changed promise needs anchors. | The full promise, guidance, and a JSON Schema for the agent's proposed `Anchors` object. |

For an anchor proposal, inspect the repository and reply with specific file globs, symbols, config keys, or literals that tie the promise to its implementation. Leave `confirmed` unset or false until a human confirms the proposal. The tool reads the promise and provides context for this step.

Tool results are available as structured MCP content and as JSON text. To embed the server with a custom store, call `createServer(store)` with a `PromiseStore` from `@divina/core` and connect it to an MCP transport.
