# Divina MCP server

Divina gives coding agents the commitments that apply to the files they plan to edit or the changes they are reviewing. The agent uses the match reasons and sources to judge whether a change breaks a promise. The server runs locally over stdio and makes no model calls.

## Build and configure

From the Divina checkout, run these commands with Node.js 20 or newer.

```sh
pnpm install
pnpm --filter @divina/mcp... build
```

The package also exposes the `divina-mcp` executable when installed. The examples below run the built entry point from a checkout. Replace both absolute paths with your own. Set `DIVINA_PROMISES` to the local promise file for the project. If you omit it, the default is `PROMISES.md`, relative to the server's working directory. See [the format](../../docs/promises-format.md).

### Local or hosted promises

With no other settings the server reads the local file, exactly as above. To read a hosted project instead, set `DIVINA_STORE=remote` (or `"store": "remote"` in a `divina.json` in the server's working directory) together with `DIVINA_URL`, `DIVINA_ORG`, `DIVINA_PROJECT` and a token in `DIVINA_TOKEN`. **A token alone never switches the store.** The token is read only from the environment. Keys, precedence and the offline behaviour are in [`packages/remote-store/README.md`](../remote-store/README.md). The server registers the same five tools either way.

```json
"env": {
  "DIVINA_STORE": "remote",
  "DIVINA_URL": "https://divina.example.com",
  "DIVINA_ORG": "acme",
  "DIVINA_PROJECT": "web-app",
  "DIVINA_TOKEN": "<set in your shell or secret store, not in the file>"
}
```

If the hosted server cannot be reached, the default `remote.onUnavailable: "snapshot"` uses the last cached copy or the local file and the `source` below says so; with `"fail"` the tool returns an error.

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
        "DIVINA_PROMISES": "/absolute/path/to/project/PROMISES.md",
        "DIVINA_ROOT": "/absolute/path/to/project"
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
DIVINA_PROMISES = "/absolute/path/to/project/PROMISES.md"
DIVINA_ROOT = "/absolute/path/to/project"
```

## Tools

| Tool | When to use it | Result |
| --- | --- | --- |
| `list_promises` | Look up recorded commitments or find an ID. | Promise summaries with ID, statement, severity, source, and owner if set. |
| `explain_promise { id }` | Check the source, scope, or exact terms of a known promise. | The complete promise record, including any structured value and anchors. |
| `promises_for_files { paths }` | Before editing, pass the repository-relative paths you plan to change. | Relevant promises with match reasons. |
| `promises_for_diff { diff }` | After editing or during review, pass a unified diff such as the output of `git diff`. | Touched promises with match reasons, severity, source, and owner if set. |
| `suggest_anchors { id, root? }` | A new or changed promise needs anchors. | The full promise, guidance, `anchorsSchema`, ranked `suggestion` lists with evidence and warnings, and a `truncated` flag. |

The tool scans the local repository without editing `PROMISES.md`. The scan root comes from the call's `root`, then `DIVINA_ROOT`, then the server's working directory. The promise still comes from the configured store. The reader honours root and nested `.gitignore` rules and skips symlinks, binary files, `.git`, `node_modules`, `dist`, and files over 256 KiB. Ranking uses up to 1,000 files and 4 MiB of text. The scan times out after three seconds. A scan that hits a limit returns `truncated: true` and a warning. A timeout returns existing anchors without new evidence.

This excerpt was captured from `suggest_anchors` for a fixture with `refund_window_days = 30` and `export const refundWindowDays = 30;` at `src/billing/policy.ts:2`. The full result also includes the promise, guidance, schema, and store source.

```json
{
  "suggestion": {
    "files": ["src/billing/policy.ts"],
    "symbols": ["refundWindowDays"],
    "keys": [],
    "literals": ["30 near refund|window in src/billing/**"],
    "ignore": [],
    "evidence": [
      {
        "anchor": "src/billing/policy.ts",
        "path": "src/billing/policy.ts",
        "line": 2,
        "why": "Value key refundWindowDays and value 30 on the same line"
      },
      {
        "anchor": "refundWindowDays",
        "path": "src/billing/policy.ts",
        "line": 2,
        "why": "Value key refundWindowDays and value 30 on the same line"
      },
      {
        "anchor": "30 near refund|window in src/billing/**",
        "path": "src/billing/policy.ts",
        "line": 2,
        "why": "Value key refundWindowDays and value 30 on the same line"
      }
    ],
    "warnings": []
  },
  "truncated": false
}
```

Review the evidence and warnings, then use [`divina anchors apply`](../cli/README.md#divina-anchors-apply-id---root-dir---yes) to preview and approve a merge into the local `PROMISES.md`. After reviewing the resulting anchors, a human sets `confirmed: true`.

Tool results are available as structured MCP content and as JSON text. Every result carries a short `source` string that says which store served it, never a URL or token: `local:PROMISES.md` (path relative to the working directory), `remote:acme/web-app`, or `remote:acme/web-app (offline snapshot; server unreachable)`. For example, `list_promises` returns `{ "promises": [...], "source": "local:PROMISES.md" }`. To embed the server with a custom store, call `createServer(store, { source })` with a `PromiseStore` from `@divina/core` (`source` is optional, a string or a function, and is omitted from results when not set) and connect it to an MCP transport.
