# Divina MCP server

Divina gives coding agents the commitments that apply to the files they plan to edit or the changes they are reviewing. The agent uses the match reasons and sources to judge whether a change breaks a promise. The server runs locally over stdio and makes no model calls.

Published as [`@getdivina/mcp`](https://www.npmjs.com/package/@getdivina/mcp); the executable is `divina-mcp`. Needs Node.js 20 or newer.

## Install and configure

No install is needed: the examples below start the server with `npx -y @getdivina/mcp`. Pin a version (`npx -y @getdivina/mcp@0.1.1`) so an agent config does not change when a new release is published. Add the library API with `npm install @getdivina/mcp` only if you want `createServer` (the package exports that one function; the `divina-mcp` binary is the normal entry point).

To run from a checkout instead, run `pnpm install && pnpm --filter @getdivina/mcp... build` at the repo root and use `node /absolute/path/to/divina/packages/mcp/dist/bin.js` as the command.

In the examples, replace the absolute paths with your own. Set `DIVINA_PROMISES` to the local promise file for the project. If you omit it, the default is `PROMISES.md`, relative to the server's working directory. See [the format](../../docs/promises-format.md).

### Local or hosted promises

With no other settings the server reads the local file, exactly as above. To read a hosted project instead, set `DIVINA_STORE=remote` (or `"store": "remote"` in a `divina.json` in the server's working directory) together with `DIVINA_URL`, `DIVINA_ORG`, `DIVINA_PROJECT` and a token in `DIVINA_TOKEN`. **A token alone never switches the store.** The token is read only from the environment. Keys, precedence and the offline behaviour are in [`packages/remote-store/README.md`](../remote-store/README.md). The five tools below are registered either way. A remote store additionally registers the four hosted tools in [Hosted tools](#hosted-tools); a local store never does.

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
      "command": "npx",
      "args": ["-y", "@getdivina/mcp@0.1.1"],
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
command = "npx"
args = ["-y", "@getdivina/mcp@0.1.1"]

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

Tool results are available as structured MCP content and as JSON text. Every result carries a short `source` string that says which store served it, never a URL or token: `local:PROMISES.md` (path relative to the working directory), `remote:acme/web-app`, or `remote:acme/web-app (offline snapshot; server unreachable)`. For example, `list_promises` returns `{ "promises": [...], "source": "local:PROMISES.md" }`. To embed the server with a custom store, call `createServer(store, { source })` with a `PromiseStore` from `@getdivina/core` (`source` is optional, a string or a function, and is omitted from results when not set) and connect it to an MCP transport.

## Hosted tools

Registered only when the resolved store is remote. The token needs the scope listed for each tool. Every result also carries `source`.

| Tool | Scope | Purpose |
| --- | --- | --- |
| `get_impact { promiseIds }` | `impact:read` | Counts of accounts in scope and conflicting, per promise. No customer names. |
| `request_decision { promiseId, summary, requestedOutcome, prUrl }` | `approvals:request` | Ask a human to decide when a change deliberately conflicts with a promise. |
| `decision_status { approvalId }` | `approvals:request` | State, decider role and time. No names or notes. |
| `report_finding { repo, prRef?, headSha?, severity, verdict?, matches }` | `findings:write` | Record detector metadata (kind, path, anchor per match) as an `agent` finding. Excerpts are not accepted. |

`prUrl` is required: the server needs an https PR link without query or fragment. `summary` is limited to 1,200 characters and `requestedOutcome` to 500. Anything that looks like a diff or a fenced code block is refused before a request is made. Repeating the same `request_decision` call reuses one idempotency key, so a retry does not create a second approval.

`get_impact` example result:

```json
{
  "mode": "counts",
  "promises": [{ "id": "refund-window-annual", "accountsInScope": 42, "accountsConflicting": 7, "warnings": [] }],
  "note": "Counts only; no customer names. ...",
  "source": "remote:acme/web-app"
}
```

Counts are shown exactly as the server sends them. A project that exposes links gets `{ "mode": "link-only", "link": "/v1/orgs/acme/impact?promises=refund-window-annual" }` instead.

`request_decision` example result. The agent must stop and tell the human:

```json
{
  "approvalId": "6f1c2b0e-3a4d-4e5f-8a9b-0c1d2e3f4a5b",
  "state": "pending",
  "routedRole": "approver",
  "next": "STOP. Tell the human that approval 6f1c... is waiting for a decision ... Do NOT edit or \"fix\" the promise ...",
  "source": "remote:acme/web-app"
}
```

Errors are short fixed messages, never the token, URL or server response text: 401 bad token, 403 missing scope, 404 unknown ID, 429 rate limited, 5xx server error. If the server cannot be reached, the tool returns an error saying the hosted server is unreachable and nothing was recorded, whatever `remote.onUnavailable` says (that setting only governs promise reads). The MCP server keeps running.
