# Quick start

Run Divina from source with Git, Node.js 20 or newer, and the pnpm version pinned in [package.json](../package.json). The npm release workflow exists and packages are currently unpublished.

```sh
git clone https://github.com/shreyas-dhakal/divina.git
cd divina
pnpm install --frozen-lockfile
pnpm build
export DIVINA_SOURCE="$PWD"
```

## 1. Record a promise

In an existing Git repository, define the shell command and initialise the file. Use a disposable repository if you want to reproduce the example below.

```sh
divina() { node "$DIVINA_SOURCE/packages/cli/dist/index.js" "$@"; }
divina init
```

```text
Created PROMISES.md.
```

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
divina validate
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
divina anchors suggest refund-window-annual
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
divina anchors apply refund-window-annual
```

The command shows a diff and prompts before writing. In a disposable scripted run `--yes` accepts it directly. Review the resulting anchors before setting `confirmed: true` under `anchors`.

## 3. Check a change

Commit the promise and original policy, then edit the policy. If Git prompts for an author, configure your identity for the disposable repository.

```sh
git add PROMISES.md src/billing/refunds/policy.ts
git commit -m 'Add refund policy'
printf '%s\n' 'export const refundWindowDays = 14;' > src/billing/refunds/policy.ts
divina check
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

A touch asks the agent or reviewer to check the applicable terms. By default, the CLI checks `git diff HEAD`. Run `git add -N <file>` to include a new file, or `divina check --base main` to check committed branch changes against `main`. With `--fail-on-enforced`, the example exits 1. [CLI reference](../packages/cli/README.md)

## 4. Register MCP and install the agent skill

From your project root, with Claude Code installed:

```sh
claude mcp add divina -- node "$DIVINA_SOURCE/packages/mcp/dist/bin.js"
mkdir -p .claude/skills && cp -r "$DIVINA_SOURCE/skills/divina" .claude/skills/divina
```

The stdio server reads `PROMISES.md` from its working directory by default. Use `DIVINA_PROMISES` for a different file and `DIVINA_ROOT` for a different anchor scan root. Tools observed over stdio in local and remote modes:

```text
list_promises
explain_promise
promises_for_files
promises_for_diff
suggest_anchors
```

With an explicitly configured remote store, the same tool listing also returned:

```text
get_impact
request_decision
decision_status
report_finding
```

The hosted tools require their respective token scopes. See [Claude Code, Codex and Cursor setup](agents/README.md) and [tool schemas](../packages/mcp/README.md).

## 5. Add the GitHub Action

Save this as `.github/workflows/divina.yml` in your repository.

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
divina sync pull --diff
divina sync pull
```

Pull takes published promise membership and business fields from the server and keeps repository anchors on matching IDs. Commit any local promise edits before pulling or use `--force` after reviewing the diff. The baseline in `.divina/sync.json` contains fingerprints that you can commit with the Markdown or manage per checkout.

After a local anchor edit, compare the base and push.

```sh
divina sync status
divina sync push
```

This is the consecutive pull, status and push output from a local API run with the five example promises.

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
divina check --report
```

A business-field conflict names the field and its repo-edit approval ID, explains how to follow it, and exits 1. Reporting needs an `owner/name` Git origin or `GITHUB_REPOSITORY`. A successful report prints its finding ID to stderr. The check runs locally and sends promise IDs, match metadata and ref information. Add `--report-required` to fail the command if reporting fails. [Sync and reporting reference](../packages/cli/README.md)
