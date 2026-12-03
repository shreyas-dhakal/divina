# Quick start

Five minutes from nothing to a coding agent that flags a change that breaks a promise. Nothing is installed globally.

## Which route works today

The `@divina/*` packages are **not published to npm yet** (`npm view @divina/cli` returns 404). So:

- **Works today: from source.** Clone, build, run `node …/dist/index.js`. Every output on this page comes from this route.
- **Once published:** the `npx @divina/cli …` and `npx -y @divina/mcp` forms below. They are the intended commands; they will not work until the packages are on npm.

Set up from source once (Node 20+ and pnpm 12; `corepack enable` provides pnpm):

```sh
git clone https://github.com/shreyas-dhakal/divina.git
cd divina
pnpm install
pnpm build
```

Then, in your own project, use these in place of the `npx` forms:

| Published form | From source |
| --- | --- |
| `npx @divina/cli <cmd>` | `node /path/to/divina/packages/cli/dist/index.js <cmd>` |
| `npx -y @divina/mcp` | `node /path/to/divina/packages/mcp/dist/bin.js` |

The rest of this page writes `divina <cmd>` for the CLI; read it as whichever form you use. For the shell, `alias divina='node /path/to/divina/packages/cli/dist/index.js'` does it.

## 1. Create PROMISES.md

In the root of your repository:

```sh
npx @divina/cli init
```

```text
Created PROMISES.md.

Next:
  1. Add promises to PROMISES.md (one "## id" section each) and run: divina validate
  2. Register the MCP server so your agent can read them: see packages/mcp/README.md
  3. Install the agent skill: see skills/divina/SKILL.md and docs/agents/README.md
  4. Try it: divina check            (checks your uncommitted changes)
```

`init` never overwrites an existing `PROMISES.md`. It writes a template whose example promise is inside an HTML comment, so you add your own below it.

## 2. Write one promise

Append this to `PROMISES.md` (it is the refund example from [`examples/PROMISES.md`](../examples/PROMISES.md), pointed at one directory). Change `files`, `symbols` and the literal to match your code.

```markdown
## refund-window-annual
- promise: Annual plans can be refunded pro rata within 30 days of purchase
- value: refund_window_days = 30
- scope: plan = annual
- source: Terms of Service §4.2; Acme contract, clause 7.1
- severity: block
- enforce: true
- owner: legal
- anchors:
  - files: src/billing/refunds/**
  - symbols: refundWindowDays
  - literals: 30 near refund|window in src/billing/**
  - ignore: **/*.test.ts, fixtures/**
```

`source` is required: every finding cites it. `enforce: true` is opt-in and only valid with `severity: block`; leave it out and Divina only flags. Anchors tell the detector which code the promise lives in; see [the format](promises-format.md).

## 3. Validate

```sh
npx @divina/cli validate
```

```text
PROMISES.md: 1 promise, valid.
```

A mistake never silently disables a promise. A typo such as `severty: block` fails with the line number and a suggestion (`unknown field "severty" … Did you mean "severity"?`), and exit code 1.

## 4. Change code and check

Say `src/billing/refunds/policy.ts` is committed and contains `export const refundWindowDays = 30;`. Someone changes it to 14:

```sh
npx @divina/cli check
```

```text
Touches 1 promise (1 enforced)

✗ BLOCK  refund-window-annual [enforced]: Annual plans can be refunded pro rata within 30 days of purchase
           source: Terms of Service §4.2; Acme contract, clause 7.1   owner: legal
           why: file "src/billing/refunds/**" in src/billing/refunds/policy.ts
           why: symbol "refundWindowDays" in src/billing/refunds/policy.ts: export const refundWindowDays = 14;
           why: symbol "refundWindowDays" in src/billing/refunds/policy.ts: export const refundWindowDays = 30;
           why: literal "30 near refund|window in src/billing/**" in src/billing/refunds/policy.ts: export const refundWindowDays = 30;
```

The detector says the change *touches* the promise and why. It does not say the promise is broken: your agent, or a reviewer, decides that. With no matching change, `check` prints `No promises touched by this change.`

`check` reads `git diff HEAD`, so untracked new files are not included until you `git add -N <file>`. Use `--base main` to check a branch against `main`. To make the command fail on enforced promises, for scripts and CI, add `--fail-on-enforced` (exit 1 here). Full reference: [`packages/cli/README.md`](../packages/cli/README.md).

## 5. Register the MCP server

The agent asks Divina which promises apply before and after it edits. Claude Code:

```sh
claude mcp add divina -- npx -y @divina/mcp
```

From source: `claude mcp add divina -- node /path/to/divina/packages/mcp/dist/bin.js`. By default the server reads `PROMISES.md` from its working directory; set `DIVINA_PROMISES` to point elsewhere. To read a hosted project instead, set `DIVINA_STORE=remote` plus `DIVINA_URL`, `DIVINA_ORG`, `DIVINA_PROJECT` and `DIVINA_TOKEN` (a token alone never switches the store); see [`packages/mcp/README.md`](../packages/mcp/README.md). Codex and Cursor configs, and the tool list, are in [`docs/agents/README.md`](agents/README.md) and [`packages/mcp/README.md`](../packages/mcp/README.md).

Checked against the built server: it starts over stdio and lists `list_promises`, `explain_promise`, `promises_for_files`, `promises_for_diff` and `suggest_anchors`.

## 6. Install the skill

The skill tells the agent when to call the tools and what to do with the result: fix its own code, or stop and name the owner when the task itself conflicts with a promise. For Claude Code, from your project root:

```sh
mkdir -p .claude/skills && cp -r /path/to/divina/skills/divina .claude/skills/divina
```

Other agents (Codex, Cursor) are covered in [`docs/agents/README.md`](agents/README.md).

## 7. Add the GitHub Action

Add `.github/workflows/divina.yml`:

```yaml
name: Divina promise review
on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.pull_request.base.sha }}
          persist-credentials: false
      - uses: shreyas-dhakal/divina/action@main
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

The action runs the detector on the PR diff and comments once per PR with touched promises, reasons, sources and owners. It reads `PROMISES.md` from the PR's *base* commit, so a PR cannot weaken a promise to pass its own check. A touched promise with `severity: block` and `enforce: true` fails the check; set `fail-on-enforced: "false"` for a flag-only workflow. All inputs: [`action/README.md`](../action/README.md).

## Sync with a hosted project

From the repository root, add a `divina.json` with `"store": "remote"` and the hosted project's `remote.url`, `remote.org`, and `remote.project`. Put a token with `promises:read` and `sync:write` in `DIVINA_TOKEN`. A token alone leaves Divina in local mode. See the [CLI store options](../packages/cli/README.md#choosing-the-store).

Run `divina sync pull --diff` to preview the merge, then `divina sync pull` to save it. Pull takes the server's business fields and list of promises and keeps existing repository anchors. Commit local changes first, or use `--force` to allow the merge over an uncommitted file. Keep `.divina/sync.json` alongside the Markdown to share its base across checkouts, or add it to `.gitignore` to manage the base per checkout. It stores fingerprints and revision metadata. `divina init` does not create it.

Here is output captured from a fixture project after a pull and an anchor edit:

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

Pushing business-field edits opens approvals and exits 1 when a conflict is reported. The output names the fields and approval ID. To send finding metadata after a local check, add `--report` and give the token `findings:write`. Use `--report-required` when a reporting error should fail the command. [CLI sync and reporting reference](../packages/cli/README.md#divina-sync-statuspullpush).

## What next

- Call `suggest_anchors` for a new promise, review its evidence, and preview the local merge with `divina anchors apply <id>`. After approving the diff, set `confirmed: true` in `PROMISES.md`. See [writing good anchors](promises-format.md#writing-good-anchors).
- [Architecture](architecture.md), [CONTRIBUTING](../CONTRIBUTING.md).
