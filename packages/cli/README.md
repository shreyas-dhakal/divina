# @divina/cli

The `divina` command: create, validate and list your `PROMISES.md`, and check a diff against it. It is deterministic and makes no model calls.

> Not on npm yet. Until it is published, build from a checkout (`pnpm install && pnpm build` at the repo root) and run `node packages/cli/dist/index.js <command>` wherever this page says `divina`. Once published: `npx @divina/cli <command>`. Needs Node 20+.

See the [quick start](../../docs/quickstart.md) for the full walk-through and [the format](../../docs/promises-format.md) for `PROMISES.md`.

## Commands

### `divina init`

Creates `PROMISES.md` in the current directory with a template (the example promise is in an HTML comment). Never overwrites: if the file exists it says so and leaves it unchanged. Prints next steps either way. Exit 0.

### `divina validate [--file <path>]`

Parses the promises file and reports every problem as `file:line: message`, then the error count. On success prints `<path>: N promise(s), valid.`

| Flag | Default | Meaning |
| --- | --- | --- |
| `--file <path>` | `PROMISES.md` | Promises file. A name not ending in `.md` is read as legacy JSON. |

### `divina list [--file <path>]`

One line per promise: severity, id, `[enforced]` if it is `block` with `enforce: true`, the statement and its source. Prints `No promises.` if the file has none.

### `divina check [options]`

Finds the promises a diff touches, and why. By default it checks your uncommitted changes (`git diff HEAD`), so untracked files are invisible until `git add -N <file>`.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--diff <file\|->` | | Read a unified diff from a file, or from stdin with `-`. |
| `--base <ref>` | | Check `git diff <ref>...HEAD` instead (a branch against `main`: `--base main`). |
| `--file <path>` | `PROMISES.md` | Promises file. |
| `--format text\|json` | `text` | Output format. |
| `--fail-on-enforced` | off | Exit 1 if a touched promise has `severity: block` **and** `enforce: true`. |

`--diff` takes precedence over `--base`. If the promises file has any error, `check` fails with all of them (exit 2) rather than skipping the bad promise.

## Exit codes

| Code | When |
| --- | --- |
| 0 | Success. This is also the code for `check` when promises are touched, unless `--fail-on-enforced` applies. |
| 1 | `check --fail-on-enforced` and a touched promise is `block` + `enforce`; or `validate` found errors. |
| 2 | Error: unknown command, bad `--format`, unreadable file or diff, invalid promises file, `git` failure. |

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
