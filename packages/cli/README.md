# @divina/cli

The `divina` command: create, validate and list your `PROMISES.md`, and check a diff against it. It is deterministic and makes no model calls.

> Not on npm yet. Until it is published, build from a checkout (`pnpm install && pnpm build` at the repo root) and run `node packages/cli/dist/index.js <command>` wherever this page says `divina`. Once published: `npx @divina/cli <command>`. Needs Node 20+.

See the [quick start](../../docs/quickstart.md) for the full walk-through and [the format](../../docs/promises-format.md) for `PROMISES.md`.

## Commands

### `divina init`

Creates `PROMISES.md` in the current directory with a template (the example promise is in an HTML comment). Never overwrites: if the file exists it says so and leaves it unchanged. Prints next steps either way. Exit 0.

### `divina validate [--file <path>]`

Validates a **local** promises file only. It never reads a server and ignores `--store`; if your environment or `divina.json` selects a hosted project it says so on stderr (`divina: validate only checks the local file; promises on the server are not validated`). Parses the file and reports every problem as `file:line: message`, then the error count. On success prints `<path>: N promise(s), valid.`

| Flag | Default | Meaning |
| --- | --- | --- |
| `--file <path>` | `PROMISES.md` | Promises file. A name not ending in `.md` is read as legacy JSON. |

### `divina list [store options]`

One line per promise: severity, id, `[enforced]` if it is `block` with `enforce: true`, the statement and its source. Prints `No promises.` if the file has none.

### `divina anchors suggest <id> [--root dir] [--format text|json]`

Reads `PROMISES.md` from `--root` (default: current directory) and prints ranked anchor lists, evidence with one-based line numbers, and warnings. JSON prints the promise ID and the same lists, evidence and warnings as structured data. The scan uses the core reader's ignore rules and skips symlinks, binary files, and files over 256 KiB. Both anchor commands use the local file.

### `divina anchors apply <id> [--root dir] [--yes]`

Regenerates suggestions, validates the proposed Markdown and prints a diff. Approve the diff in an interactive terminal or pass `--yes`. The merge keeps existing anchor entries and edits only that promise's anchors. Adding anchors resets an existing `confirmed: true` to `false` so a human can review the updated block and set `confirmed: true`.

Output from a fixture with `refund_window_days = 30` in `PROMISES.md` and `export const refundWindowDays = 30;` at `src/billing/policy.ts:2`:

```text
$ divina anchors suggest annual-refund
Suggested anchors for annual-refund
files:
  - src/billing/policy.ts  (src/billing/policy.ts:2 · Value key refundWindowDays and value 30 on the same line)
symbols:
  - refundWindowDays  (src/billing/policy.ts:2 · Value key refundWindowDays and value 30 on the same line)
literals:
  - 30 near refund|window in src/billing/**  (src/billing/policy.ts:2 · Value key refundWindowDays and value 30 on the same line)
$ divina anchors apply annual-refund --yes
--- a/PROMISES.md
+++ b/PROMISES.md
@@ -7,0 +8,4 @@
+- anchors:
+  - files: src/billing/policy.ts
+  - symbols: refundWindowDays
+  - literals: 30 near refund|window in src/billing/**
Applied anchors for annual-refund. Review them before setting confirmed: true.
```

### `divina check [options]`

Finds the promises a diff touches, and why. By default it checks your uncommitted changes (`git diff HEAD`), so untracked files are invisible until `git add -N <file>`.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--diff <file\|->` | | Read a unified diff from a file, or from stdin with `-`. |
| `--base <ref>` | | Check `git diff <ref>...HEAD` instead (a branch against `main`: `--base main`). |
| `--file <path>` | `PROMISES.md` | Local promises file. |
| `--format text\|json` | `text` | Output format. |
| `--fail-on-enforced` | off | Exit 1 if a touched promise has `severity: block` **and** `enforce: true`. |

`check` also takes the store options below. `--diff` takes precedence over `--base`. If the promises file has any error, `check` fails with all of them (exit 2) rather than skipping the bad promise.

## Choosing the store

`list` and `check` read `PROMISES.md` by default, exactly as before. A hosted project is used only when you ask for it: `--store remote`, `DIVINA_STORE=remote`, or `"store": "remote"` in a `divina.json` at the repo root. **A token alone never switches the store.** Settings resolve flag, then environment, then `divina.json`, then default.

| Flag | Environment | `divina.json` | Meaning |
| --- | --- | --- | --- |
| `--store local\|remote` | `DIVINA_STORE` | `store` | Which store to read. Default `local`. |
| `--file <path>` | `DIVINA_PROMISES` | `local.path` | Local file, and the snapshot used when the server is down. |
| `--remote-url <url>` | `DIVINA_URL` | `remote.url` | Server URL. HTTPS (plain `http` only for localhost). |
| `--org <slug>` | `DIVINA_ORG` | `remote.org` | Organisation. |
| `--project <slug>` | `DIVINA_PROJECT` | `remote.project` | Project. |
| none | `DIVINA_TOKEN` | `remote.tokenEnv` (name of the variable) | Token with `promises:read`. Only ever read from the environment, never from a file or a flag. |

`remote.onUnavailable` (`divina.json` only) is `snapshot` (default) or `fail`. With `snapshot`, an unreachable server prints a warning and the command uses the last cached copy, then the local file. With `fail`, or with no snapshot, the command exits 2; it never reports a clean result it could not check. Full key list: [`packages/remote-store/README.md`](../remote-store/README.md).

Run from a directory containing `PROMISES.md`, with a token in the environment and the hosted project given by flags (output captured from a fixture server on localhost):

```text
$ divina list --store remote --remote-url http://127.0.0.1:50675 --org acme --project web-app
divina: reading promises from remote project acme/web-app
✗ BLOCK  export-no-ads: Phone numbers collected for account security are never used for marketing  (Privacy policy §2, FTC consent order)
✗ BLOCK  log-retention: Customer audit logs are retained for 90 days, then deleted  (Data Processing Addendum §3.4)
⚠ REVIEW  onboarding-call-acme: Acme was promised SSO at no extra charge on the annual plan  (Sales call with Acme, 12 Nov)
…
```

With the server stopped and the default `snapshot` policy:

```text
$ divina list --store remote --remote-url http://127.0.0.1:50701 --org acme --project web-app
divina: reading promises from remote project acme/web-app
Divina network request failed (http://127.0.0.1:50701); using an offline snapshot
✗ BLOCK  export-no-ads: …
```

With `{"remote": {"onUnavailable": "fail"}}` in `divina.json`:

```text
$ divina list --store remote --remote-url http://127.0.0.1:50701 --org acme --project web-app
divina: reading promises from remote project acme/web-app
divina: Divina network request failed (http://127.0.0.1:50701)
$ echo $?
2
```

## Exit codes

| Code | When |
| --- | --- |
| 0 | Success. This is also the code for `check` when promises are touched, unless `--fail-on-enforced` applies. |
| 1 | `check --fail-on-enforced` and a touched promise is `block` + `enforce`; or `validate` found errors. |
| 2 | Error: unknown command, bad `--format` or `--store`, missing remote settings or token, server unreachable with `onUnavailable: fail` or no snapshot, unreadable file or diff, invalid promises file, `git` failure. |

Flag-only by default: without `--fail-on-enforced`, `check` never fails because of what it finds.

## Output

Text, for a change of `refundWindowDays` from 30 to 14 against the refund promise in [`examples/PROMISES.md`](../../examples/PROMISES.md) (one directory narrowed):

```text
Touches 1 promise (1 enforced)

✗ BLOCK  refund-window-annual [enforced]: Annual plans can be refunded pro rata within 30 days of purchase
           source: Terms of Service §4.2; Acme contract, clause 7.1   owner: legal
           why: file "src/billing/refunds/**" in src/billing/refunds/policy.ts
           why: symbol "refundWindowDays" in src/billing/refunds/policy.ts: export const refundWindowDays = 14;
           why: symbol "refundWindowDays" in src/billing/refunds/policy.ts: export const refundWindowDays = 30;
           why: literal "30 near refund|window in src/billing/**" in src/billing/refunds/policy.ts: export const refundWindowDays = 30;
```

A change that touches nothing prints `No promises touched by this change.`

JSON (`--format json`), same run:

```json
{
  "touched": [
    {
      "id": "refund-window-annual",
      "promise": "Annual plans can be refunded pro rata within 30 days of purchase",
      "severity": "block",
      "source": "Terms of Service §4.2; Acme contract, clause 7.1",
      "owner": "legal",
      "enforce": true,
      "reasons": [
        {
          "kind": "file",
          "anchor": "src/billing/refunds/**",
          "path": "src/billing/refunds/policy.ts"
        },
        {
          "kind": "symbol",
          "anchor": "refundWindowDays",
          "path": "src/billing/refunds/policy.ts",
          "line": "export const refundWindowDays = 14;"
        },
        {
          "kind": "symbol",
          "anchor": "refundWindowDays",
          "path": "src/billing/refunds/policy.ts",
          "line": "export const refundWindowDays = 30;"
        },
        {
          "kind": "literal",
          "anchor": "30 near refund|window in src/billing/**",
          "path": "src/billing/refunds/policy.ts",
          "line": "export const refundWindowDays = 30;"
        }
      ]
    }
  ],
  "enforcedCount": 1
}
```

`owner` is `null` when the promise has none. `reasons[].kind` is `file`, `symbol`, `key` or `literal`; `line` is absent for file matches. The detector reports that a promise is *touched*, not that it is broken.

## Use in scripts

```sh
divina check --base origin/main --fail-on-enforced --format json > divina.json
```

For pull requests, the [GitHub Action](../../action/README.md) does this and comments on the PR.
