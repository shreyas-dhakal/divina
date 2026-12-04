# @getdivina/cli

The `divina` command: create, validate and list promises, check diffs, suggest and apply anchors, sync with hosted projects, and report findings. It is deterministic and makes no model calls.

Published as [`@getdivina/cli`](https://www.npmjs.com/package/@getdivina/cli); the command is `divina`. Run it without installing: `npx @getdivina/cli <command>`, or add it to a project with `npm install --save-dev @getdivina/cli` and run `npx divina <command>`. Needs Node.js 20 or newer. It is a command-line tool, not a library: importing the package runs the CLI. The examples below write `divina <command>`; prefix them with `npx @getdivina/cli` (or `npx divina` after a local install). To run from a checkout instead, see [develop from source](../../docs/quickstart.md#contributing-develop-from-source).

See the [quick start](../../docs/quickstart.md) for the full walk-through and [the format](../../docs/promises-format.md) for `PROMISES.md`.

## Commands

### `divina init`

Creates `PROMISES.md` in the current directory with a template (the example promise is in an HTML comment). Never overwrites: if the file exists it says so and leaves it unchanged. Prints next steps either way. Exit 0.

### `divina validate [--file <path>]`

Validates a **local** promises file. `--file` selects a different file. If the resolved configuration selects a hosted project, it says on stderr `divina: validate only checks the local file; promises on the server are not validated`. Markdown diagnostics include `file:line: message`, followed by the error count. On success prints `<path>: N promise(s), valid.`

| Flag | Default | Meaning |
| --- | --- | --- |
| `--file <path>` | `PROMISES.md` | Promises file. Case-insensitive `.md` and `.markdown` extensions select Markdown. Other names select legacy JSON. |

### `divina list [store options]`

One line per promise: severity, id, `[enforced]` if it is `block` with `enforce: true`, the statement and its source. Prints `No promises.` if the file has none.

### `divina skill install --agent claude|codex|cursor|all`

Installs the agent skill that is bundled in this package (0.2.0 or newer), so you do not need a checkout of the repository. It writes the skill where each agent looks for it and adds one instruction line to `CLAUDE.md` or `AGENTS.md`:

| Agent | Skill | Instruction line in |
| --- | --- | --- |
| `claude` | `.claude/skills/divina/SKILL.md` | `CLAUDE.md` |
| `codex` | `.agents/skills/divina/SKILL.md` | `AGENTS.md` |
| `cursor` | `.cursor/rules/divina.mdc` (a rule, because Cursor has no skill loader) | `AGENTS.md` |

```text
$ divina skill install --agent claude
created   .claude/skills/divina/SKILL.md
created   CLAUDE.md: instruction line
$ divina skill install --agent claude
up to date .claude/skills/divina/SKILL.md
```

It never overwrites a file that differs from the bundled skill: it prints `skipped` and exits 1 unless you pass `--force`. Other flags: `--dry-run` (preview, write nothing), `--no-instruction`, and `--user` (Claude Code only: install into your home directory). It refuses to write through a symbolic link. `divina skill print` prints the bundled `SKILL.md` and `divina skill path` says where it is. Known quirk (0.2.0): `--dry-run` words each action as "would created" and, with `--agent all`, lists the `AGENTS.md` instruction line twice, because nothing is written between the Codex and Cursor steps. A real run writes it once.

### `divina --version`

Prints the package version (`0.2.0`). `-v` and `version` do the same.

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
| `--report` | off | Report the finding to the selected remote project after the local check. |
| `--report-required` | off | Report the finding and exit 2 if reporting fails. |

`check` also takes the store options below. `--diff` takes precedence over `--base`. If the promises file has any error, `check` fails with all of them (exit 2) rather than skipping the bad promise.

Reporting requires `findings:write` in addition to `promises:read`. The report uses an `owner/name` Git origin or `GITHUB_REPOSITORY` and sends the ref, commit SHA when available, highest touched severity, promise IDs, and matching anchor and path metadata. Diffs and matched source lines stay local. The typed hosted client currently omits optional redacted excerpts. Successful reports print a finding ID to stderr so JSON check output stays machine-readable. Reporting errors print to stderr and preserve the check result unless `--report-required` is set.

### `divina sync status|pull|push`

Run sync from a Git worktree with an explicitly configured remote project. `status` and `pull` need `promises:read`. `push` needs `sync:write`.

- `divina sync status` compares the current server base to the one saved with the local file. It lists added, changed, and retired server promises and distinguishes local anchor edits from changes to business fields. With no saved base it compares local records against the current export.
- `divina sync pull` takes business fields and promise membership from the server and keeps repository anchors for matching IDs, including anchor removals. It takes server anchors for new IDs and removes promises retired on the server. Pull refuses staged, unstaged, ignored, and untracked changes to the promises file unless you use `--force`. `--diff` previews the merge without writing the file or the base. Review and push any intended business-field edits before pulling, since pull replaces them with the server values.
- `divina sync push` sends the local Markdown and its saved base, if present. It prints `unchanged`, `updated`, `unknown`, or `conflict` for each promise. A conflict names the edited fields and a repo-edit approval ID (state `pending`, plus `anchors applied` when anchors were saved). The server keeps its own value. Routed reviewers (admin or approver sessions) approve or reject the approval through the server's approvals API (`GET /approvals?kind=repo_edit`); approval applies the proposed fields, rejection or expiry after seven days leaves the server value. Follow it with the MCP `decision_status` tool or `HostedClient.getDecisionStatus(id)`. The web app has no approvals inbox yet. A known stale base can still be pushed and the response lists which promises changed on the server. An unknown base exits 2. Use `sync pull --diff` to review the current export before re-establishing the base.

Pull records the project base and field fingerprints in `.divina/sync.json` at the worktree root. Push refreshes anchor fingerprints and keeps the business base associated with the local file. The metadata contains no token or promise text and is safe to commit alongside `PROMISES.md` or to ignore if each checkout will maintain its own base. `divina init` creates only `PROMISES.md`.

Output captured from a hosted fixture after pulling and editing only the refund anchors:

```text
$ divina sync status
Server base: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
Local base:  aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
Server changes: none
Local edits:
  refund: anchors-only
$ divina sync push
refund: updated
```

## Choosing the store

`list` and `check` read `PROMISES.md` by default, exactly as before. A hosted project is used only when you ask for it: `--store remote`, `DIVINA_STORE=remote`, or `"store": "remote"` in a `divina.json` in the current working directory. **A token alone never switches the store.** Settings resolve flag, then environment, then `divina.json`, then default.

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
| 1 | An enforced check matched, `validate` found errors, or `sync push` returned one or more conflicts. |
| 2 | A usage or runtime error, including a failed required finding report, a refused sync pull, or an unknown sync base. |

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
divina check --base origin/main --fail-on-enforced --format json > check-result.json
```

For pull requests, the [GitHub Action](../../action/README.md) does this and comments on the PR.
