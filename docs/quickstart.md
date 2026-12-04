# Quick start

Divina runs from npm. You need Node.js 20 or newer and a Git repository. Nothing is installed globally: `npx` fetches the packages on first use. To work on Divina itself, see [Develop from source](#contributing-develop-from-source) at the end.

The packages are published as `@getdivina/cli` (the `divina` command), `@getdivina/mcp` (the `divina-mcp` server), and the libraries `@getdivina/spec`, `@getdivina/core` and `@getdivina/remote-store`. All five were checked from an empty directory with no npm credentials: `npm install @getdivina/cli @getdivina/mcp` works, and `npm audit signatures` reports verified registry signatures and attestations (the releases carry provenance).

The examples run the CLI as `npx @getdivina/cli <command>`. To type `npx divina <command>` instead, install it in the project once with `npm install --save-dev @getdivina/cli`.

## 1. Record a promise

In an existing Git repository, create the file. Use a disposable repository if you want to reproduce the example below.

```sh
npx @getdivina/cli init
```

```text
Created PROMISES.md.

Next:
  1. Add promises to PROMISES.md (one "## id" section each) and run: divina validate
  2. Register the MCP server so your agent can read them: npx -y @getdivina/mcp
     (Claude Code, Codex and Cursor setup: https://github.com/shreyas-dhakal/divina/blob/main/docs/agents/README.md)
  3. Install the agent skill: divina skill install --agent claude   (or codex, cursor, all)
  4. Try it: divina check            (checks your uncommitted changes)
```

npx may print a one-time notice that it will install `@getdivina/cli` the first time. The "Next" steps are the npm-based ones: steps 4 and 5 below and the [agent setup](agents/README.md). (This output is from `@getdivina/cli` 0.2.0; 0.1.0 printed repository paths instead.)

Append this promise. The commented template can stay in the file.

```markdown
## refund-window-annual
- promise: Annual plans can be refunded pro rata within 30 days of purchase
- value: refund_window_days = 30
- scope: plan = annual
- source: Terms of Service §4.2
- severity: block
- enforce: true
- owner: legal
```

```sh
npx @getdivina/cli validate
```

```text
PROMISES.md: 1 promise, valid.
```

`source` names the commitment's origin. `enforce: true` only applies to `severity: block` and is optional. See the [format reference](promises-format.md).

## 2. Suggest and apply anchors

Create the example refund policy in your disposable repository and ask Divina to locate the promise in the code.

```sh
mkdir -p src/billing/refunds
printf '%s\n' 'export const refundWindowDays = 30;' > src/billing/refunds/policy.ts
npx @getdivina/cli anchors suggest refund-window-annual
```

```text
Suggested anchors for refund-window-annual
files:
  - src/billing/refunds/policy.ts  (src/billing/refunds/policy.ts:1 · Value key refundWindowDays and value 30 on the same line)
symbols:
  - refundWindowDays  (src/billing/refunds/policy.ts:1 · Value key refundWindowDays and value 30 on the same line)
literals:
  - 30 near days|refund in src/billing/refunds/**  (src/billing/refunds/policy.ts:1 · Value key refundWindowDays and value 30 on the same line)
```

```sh
npx @getdivina/cli anchors apply refund-window-annual
```

The command shows a diff and prompts before writing. In a disposable scripted run `--yes` accepts it directly and prints:

```text
--- a/PROMISES.md
+++ b/PROMISES.md
@@ -30,0 +31,4 @@
+- anchors:
+  - files: src/billing/refunds/policy.ts
+  - symbols: refundWindowDays
+  - literals: 30 near days|refund in src/billing/refunds/**
Applied anchors for refund-window-annual. Review them before setting confirmed: true.
```

Review the resulting anchors before setting `confirmed: true` under `anchors`.

## 3. Check a change

Commit the promise and original policy, then edit the policy. If Git prompts for an author, configure your identity for the disposable repository.

```sh
git add PROMISES.md src/billing/refunds/policy.ts
git commit -m 'Add refund policy'
printf '%s\n' 'export const refundWindowDays = 14;' > src/billing/refunds/policy.ts
npx @getdivina/cli check
```

```text
Touches 1 promise (1 enforced)

✗ BLOCK  refund-window-annual [enforced]: Annual plans can be refunded pro rata within 30 days of purchase
           source: Terms of Service §4.2   owner: legal
           why: file "src/billing/refunds/policy.ts" in src/billing/refunds/policy.ts
           why: symbol "refundWindowDays" in src/billing/refunds/policy.ts: export const refundWindowDays = 14;
           why: symbol "refundWindowDays" in src/billing/refunds/policy.ts: export const refundWindowDays = 30;
           why: literal "30 near days|refund in src/billing/refunds/**" in src/billing/refunds/policy.ts: export const refundWindowDays = 30;
```

A touch asks the agent or reviewer to check the applicable terms. By default, the CLI checks `git diff HEAD`. Run `git add -N <file>` to include a new file, or `npx @getdivina/cli check --base main` to check committed branch changes against `main`. With `--fail-on-enforced`, the example exits 1 (without it, `check` exits 0). `check --format json` prints machine-readable output. [CLI reference](../packages/cli/README.md)

## 4. Register the MCP server and install the agent skill

From your project root, with Claude Code installed:

```sh
claude mcp add divina -- npx -y @getdivina/mcp@0.1.1
```

This writes the server entry to Claude Code's config. [Codex and Cursor](agents/README.md) take the same `npx -y @getdivina/mcp` command in their own config files.

**Pin the version** (`@0.1.1` above) in agent configs: an unpinned `npx -y @getdivina/mcp` resolves the latest release each time the cache is cold, so a new release can change what your agent sees without any change on your side. Bump the pin on purpose.

Then install the agent skill, which is bundled in the CLI (0.2.0 or newer):

```sh
npx @getdivina/cli@0.2.0 skill install --agent claude     # or codex, cursor, all
```

```text
created   .claude/skills/divina/SKILL.md
created   CLAUDE.md: instruction line
```

A second run prints `up to date` and changes nothing. It never overwrites a file that differs unless you pass `--force`. See the [agent setup page](agents/README.md#install-the-skill) for Codex, Cursor and the other flags.

The stdio server reads `PROMISES.md` from its working directory by default. Use `DIVINA_PROMISES` for a different file and `DIVINA_ROOT` for a different anchor scan root. A real stdio handshake against the published `0.1.0` package lists exactly these tools in local mode:

```text
explain_promise
list_promises
promises_for_diff
promises_for_files
suggest_anchors
```

With an explicitly configured remote store (verified earlier from source, not re-run against the npm package), the same tool listing also returned:

```text
get_impact
request_decision
decision_status
report_finding
```

The hosted tools require their respective token scopes. See [Claude Code, Codex and Cursor setup](agents/README.md) and [tool schemas](../packages/mcp/README.md).

## 5. Add the GitHub Action

The Action is used straight from this repository (it is not on npm) and has not yet been run on a real GitHub repository. Save this as `.github/workflows/divina.yml` in your repository.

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

This checks the PR diff with `PROMISES.md` from the base commit and posts a PR comment when permitted. A touch fails the Action if the promise has both `severity: block` and `enforce: true`. Set `fail-on-enforced: "false"` for flag-only runs. An explicitly configured remote Action can report findings, display counts or an impact link and linked approvals, and run a separate `mode: export-pr` workflow. Approval state is informational in the check. See [workflow inputs, permissions and hosted modes](../action/README.md).

## 6. Sync and report to a hosted project

Start the [server](../apps/server/README.md#run-locally), publish a promise and provision a project token with `promises:read`, `sync:write` and, for reporting, `findings:write`. Put the token in `DIVINA_TOKEN` in your shell or secret store. In a Git worktree, create `divina.json` for your server and project. For example, the default local API URL with the server README's bootstrap project:

```json
{
  "store": "remote",
  "remote": {
    "url": "http://127.0.0.1:3000",
    "org": "acme",
    "project": "web"
  }
}
```

MCP can use the same config when started in this directory, or you can set `DIVINA_STORE=remote`, `DIVINA_URL`, `DIVINA_ORG` and `DIVINA_PROJECT` in its environment. A token alone leaves the local store selected. The web app uses `DIVINA_SERVER_URL` instead. [Store reference](../packages/remote-store/README.md) · [Web configuration](../apps/web/README.md#configuration)

```sh
npx @getdivina/cli sync pull --diff
npx @getdivina/cli sync pull
```

Pull takes published promise membership and business fields from the server and keeps repository anchors on matching IDs. Commit any local promise edits before pulling or use `--force` after reviewing the diff. The baseline in `.divina/sync.json` contains fingerprints that you can commit with the Markdown or manage per checkout.

After a local anchor edit, compare the base and push.

```sh
npx @getdivina/cli sync status
npx @getdivina/cli sync push
```

This is the consecutive pull, status and push output from a local API run with the five example promises, captured with the CLI built from source before the npm release; the hosted server is not published and is not part of the npm packages.

```text
Pulled PROMISES.md.
Base: 97de5b234eb98d3ba8de673028c1fc8607f1d810e412e3d3d2f35b4e1107528e
Server base: 97de5b234eb98d3ba8de673028c1fc8607f1d810e412e3d3d2f35b4e1107528e
Local base:  97de5b234eb98d3ba8de673028c1fc8607f1d810e412e3d3d2f35b4e1107528e
Server changes: none
Local edits:
  refund-window-annual: anchors-only
export-no-ads: unchanged
log-retention: unchanged
onboarding-call-acme: unchanged
refund-window-annual: updated
uptime-sla: unchanged
```

```sh
npx @getdivina/cli check --report
```

A business-field conflict names the field and its repo-edit approval ID, explains how to follow it, and exits 1. Reporting needs an `owner/name` Git origin or `GITHUB_REPOSITORY`. A successful report prints its finding ID to stderr. The check runs locally and sends promise IDs, match metadata and ref information. Add `--report-required` to fail the command if reporting fails. [Sync and reporting reference](../packages/cli/README.md)

## Contributing: develop from source

Only needed to change Divina itself. You need Git, Node.js 20 or newer, and the pnpm version pinned in [package.json](../package.json).

```sh
git clone https://github.com/shreyas-dhakal/divina.git
cd divina
pnpm install --frozen-lockfile
pnpm build
```

Run the built CLI and MCP server from the checkout instead of npm:

```sh
node /path/to/divina/packages/cli/dist/index.js check
node /path/to/divina/packages/mcp/dist/bin.js
```

The [CONTRIBUTING guide](../CONTRIBUTING.md) covers tests (the hosted server tests need PostgreSQL) and releases.
