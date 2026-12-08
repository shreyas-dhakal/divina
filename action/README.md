# Divina GitHub Action

Divina checks a pull request's unified diff against anchors in your local promise store. It posts one comment per pull request and updates it on subsequent runs. Each entry shows the promise ID, statement, match reasons, source, severity and owner. A match identifies a promise touched by the diff. Decide whether the change breaks that promise during review.

## Example workflow

Add `.github/workflows/divina.yml` to a repository with an existing local promise store. This example reads the store from the PR's base commit so policy changes take effect after they merge. GitHub supplies the PR diff separately.

```yaml
name: Divina promise review
on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: divina-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.pull_request.base.sha }}
          persist-credentials: false
      - uses: shreyas-dhakal/divina/action@main
        id: divina
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          comment-when-clean: "true"
```

GitHub gives fork and Dependabot PRs a read-only token by default. If GitHub denies the comment write, Divina logs a warning and still reports the counts and enforcement result. [GitHub workflow event permissions](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request).

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `github-token` | `${{ github.token }}` | Token used to read the PR diff and publish the comment. |
| `promises-path` | empty (`PROMISES.md`) | Path to the local promise file, relative to the checked-out workspace. Also the snapshot used if a hosted server is unreachable. |
| `store` | empty (`local`) | `local` or `remote`. Empty means local unless `divina.json` says `"store": "remote"`. A token alone never selects remote. |
| `server-url` | empty | Hosted server URL, for `store: remote`. Overrides `divina.json`. |
| `org` | empty | Organisation slug, for `store: remote`. |
| `project` | empty | Project slug, for `store: remote`. |
| `token` | empty | Token with `promises:read`. Add `findings:write` to report checks, `impact:read` for account counts, and `findings:read` plus `approvals:request` to show approvals. Pass a secret: `${{ secrets.DIVINA_TOKEN }}`. It is registered as a secret in the log and never written to the comment. It sets `DIVINA_TOKEN`; if `divina.json` names another `remote.tokenEnv`, set that variable with `env:` instead. |
| `oidc-audience` | empty | Enables GitHub OIDC. Use the configured server audience and grant the job `id-token: write`. Requires explicit hosted inputs. The Action uses the `token` input as a fallback if the exchange fails. |
| `mode` | `review` | `review` checks a pull request. `export-pr` opens or updates a pull request that syncs `PROMISES.md` from the server (see below). |
| `report-findings` | `true` | With a remote store and a token, report the result to the server. Ignored for a local store. |
| `report-required` | `false` | With `true`, a failure to report fails the check. Otherwise it only warns. |
| `impact` | `true` | With a remote store and a token, add account-impact counts or a link to the comment. |
| `public-impact-counts` | `false` | Print counts in a public repository when the server returns them. Off by default. |
| `fail-on-enforced` | `true` | Fail a check when a touched promise has both `severity: block` and `enforce: true`. Set to `false` for a flag-only workflow. |
| `comment-when-clean` | `false` | With `true`, publish a clean result and replace any previous findings. With `false`, clean runs leave comments alone. |

## Hosted promises

The default is unchanged: the Action reads the local file and makes no network calls. To read a hosted project (see [`docs/hosted/design.md`](../docs/hosted/design.md)):

```yaml
      - uses: shreyas-dhakal/divina/action@main
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          store: remote
          server-url: https://divina.example.com
          org: acme
          project: web-app
          token: ${{ secrets.DIVINA_TOKEN }}
```

The comment then includes `Promise source · hosted project acme/web-app`. The `fail-on-enforced` rule is the same as for a local store. Secrets are not available to workflows triggered from forks, so a fork PR with `store: remote` and no token fails with an error (`DIVINA_TOKEN must be a non-empty string`) rather than silently reading nothing.

If the server cannot be reached, the default `remote.onUnavailable: "snapshot"` (set in `divina.json`) never fails the PR for that reason. The Action reads the last cached copy or the committed `PROMISES.md` export instead, logs a warning, and puts a warning in the comment (also on an otherwise clean run, even without `comment-when-clean`) saying that the review used an offline snapshot that may be out of date. Enforced promises in the snapshot still apply under `fail-on-enforced`. With `"onUnavailable": "fail"` the step fails instead. A run that cannot load promises never reports clean.

## GitHub OIDC

For a hosted review without a stored Divina API token, configure the server mapping for this repository and workflow, then save the following as `.github/workflows/divina.yml` on the protected default branch. This example uses `main` and needs `promises:read` and `findings:write`. Use the default `remote.tokenEnv` (`DIVINA_TOKEN`) if `divina.json` configures the store. [Server setup](../docs/hosted/github-oidc.md)

```yaml
name: Divina hosted review
on:
  pull_request_target:
    branches: [main]

permissions:
  contents: read
  pull-requests: write
  id-token: write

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
          store: remote
          server-url: https://divina.example.com
          org: acme
          project: web-app
          oidc-audience: https://divina.example.com
          impact: "false"
```

Keep this job limited to the trusted base commit and the GitHub API diff. Exclude PR code and artifacts from the job. Public repositories may have an Actions policy that blocks this event. [GitHub's guidance on pull_request_target](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)

When the exchange fails, the Action uses the `token` input if supplied and otherwise fails the step. The snapshot policy applies to subsequent store reads. Both credentials from the exchange are masked in the workflow log.

## Hosted features

These features require `store: remote` and a Divina credential with the appropriate scopes. Hosted feature calls go through the typed `HostedClient` to the configured Divina server.

A full workflow with every hosted feature (token scopes: `promises:read`, `findings:write`, `findings:read`, `impact:read`, `approvals:request`):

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
          store: remote
          server-url: https://divina.example.com
          org: acme
          project: web-app
          token: ${{ secrets.DIVINA_TOKEN }}
          comment-when-clean: "true"
          report-required: "false"
```

### Reporting the result

The Action posts the check result to `POST …/findings`: promise IDs, per-promise reasons (`kind`, `path`, `anchor`, at most 20), a severity (`ok`, or the highest severity touched), a one-line count verdict, the repository, the `owner/name#number` PR reference and the head commit. It never sends a diff, a changed line or an excerpt, which the server would reject anyway. The request carries an `Idempotency-Key` derived from its content, so re-running the same check on the same commit reports the same finding. A finding records an outcome and has no effect on merge enforcement. A refused or failed report logs a warning and the PR check carries on; set `report-required: "true"` to fail the check instead. Set `report-findings: "false"` to stop reporting.

### Account impact in the comment

For touched promises the Action calls `GET …/impact` and adds counts to the comment, for example `Affects 412 accounts; 3 with a conflicting contract term`. Only counts appear: no account names, references or contract text, which the server never returns to machine tokens.

Public repositories default to no numbers, because a small count can identify a customer ([design section 6](../docs/hosted/design.md)).

| Repository | Server mode | Comment |
| --- | --- | --- |
| private | `counts` | Per-promise counts. |
| private or public | `link-only` | Only a link to the server's impact view. It needs an org-wide `impact:read` credential to open. |
| public | `counts` | A note that counts are not shown. Set `public-impact-counts: "true"` to print them anyway. |

If the event does not say whether the repository is private, the Action treats it as public. A count the server has suppressed, in the form `<5`, is printed as it is. The typed client currently accepts only whole-number counts, and the M1 server does not send suppressed values; a response with any other value is rejected, a warning is logged, and the comment omits the impact. If the token lacks `impact:read`, the comment omits the impact with a warning.

### Approved exceptions

With a remote store and a token, when a pull request touches enforced blocking promises (`severity: block`, `enforce: true`), the Action asks the server for active exceptions for exactly this pull request (`<owner>/<repo>#<number>` from GitHub's own environment) and exactly those promise ids (`GET …/exceptions`). This needs only `promises:read`, which the token already has. No extra scope or input.

- A promise with an active exception does **not** fail the check. Its comment entry says `Exception approved by <role>, expires <date>, approval <id>`.
- Every enforced promise without an active exception still fails. An exception for promise A never covers promise B, a different pull request, or a promise revised since the exception was approved (the server matches the exact PR and the promise's current revision).
- An expired exception fails. The Action also ignores an entry whose expiry has passed.
- **Fail closed.** If the lookup fails (server unreachable, any 4xx or 5xx such as a token without access, or a reply that does not validate), enforcement is not bypassed: the check keeps failing, the log warns, and the comment says enforcement stays in effect and why.
- Unchanged: `fail-on-enforced` defaults to `true`; with a local store, with no token (a fork PR without secrets), or when `fail-on-enforced` is `false` nothing is looked up and nothing changes. At most 100 enforced promises are looked up per run; any beyond that stay enforced.
- Inputs and comment text never influence the lookup. The `blocking-count` output still counts every enforced blocking promise touched, waived or not.

### Approval state

When a touched promise is enforced and blocks, the comment lists the approval requests tied to this pull request, with their state (`pending`, `approved`, `rejected`, `withdrawn`, `expired`, and an active exception with its expiry date).

**Limitation.** The server has no route to look up approvals by pull request, and a machine-readable approval status does not name its promise. The Action therefore lists this PR's findings (`GET …/findings?repo=…&pr_ref=…`, so `findings:read`), takes the approvals linked to findings that matched a blocking promise, and reads each status (`GET /approvals/{id}`, `approvals:request`). An approval shows only if it was requested with a finding of this PR (`findingId`), and the list is for the whole PR, not per promise. The listing above is informational only and does not change the check's result; approved exceptions do (see above). A failed approvals lookup only warns.

### Export pull request

`mode: export-pr` keeps `PROMISES.md` in step with the server through one pull request. Run it on a schedule or by hand; it skips every other event. It needs a Divina credential with `promises:read` and a `github-token` with `contents: write` and `pull-requests: write`. The repository must allow GitHub Actions to create pull requests. [OIDC setup for export](../docs/hosted/github-oidc.md#exchange-protocol)

```yaml
name: Divina sync
on:
  schedule:
    - cron: "17 6 * * *"
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write

jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: shreyas-dhakal/divina/action@main
        with:
          mode: export-pr
          github-token: ${{ secrets.GITHUB_TOKEN }}
          store: remote
          server-url: https://divina.example.com
          org: acme
          project: web-app
          token: ${{ secrets.DIVINA_TOKEN }}
```

The Action reads the file on the default branch through the GitHub API (no checkout is needed; `promises-path` names the file, default `PROMISES.md`), fetches the export, and compares them. If the promises differ in the server-owned fields (`promise`, `value`, `scope`, `source`, `severity`, `enforce`, `owner`) or in which promises exist, it commits the merged file to the `divina/promises-sync` branch and opens a pull request, or updates the open one. It never writes to the default branch. When nothing differs it does nothing. The output `export-status` is `unchanged`, `created` or `updated`.

The merge follows [design section 3.1](../docs/hosted/design.md): the server wins on server-owned fields and on which promises exist, and a promise removed on the server is removed from the file. The repository wins on anchors: for any promise present in the repo file, its whole `anchors` block is kept as written, and a promise new to the repo gets the server's anchors. Prose outside the promise sections is not carried over. Re-running updates the same branch and pull request, and re-running with nothing new adds no commit.

### Security notes

- The tokens are registered with `core.setSecret`, including one read from `divina.json`'s `remote.tokenEnv`, and are never written to the comment or to log lines. Failures print only the HTTP status.
- Comment text is built from validated server data (counts, enums, validated URLs), and every promise string is escaped for Markdown.
- Ordinary `pull_request` runs from forks and Dependabot may lack repository secrets. Use a local store for those runs, or opt into the trusted OIDC workflow above for hosted reviews.
- The Action contacts the GitHub API, the configured Divina server, and, with OIDC enabled, GitHub's runner identity endpoint.

## Outputs

| Output | Description |
| --- | --- |
| `export-status` | For `mode: export-pr`: `unchanged`, `created` or `updated`. |
| `touched-count` | Number of distinct promises touched by the diff. |
| `blocking-count` | Number of touched promises with `severity: block` and `enforce: true`, regardless of the `fail-on-enforced` setting. |

## Development

From the repository root, run `pnpm build`, `pnpm typecheck` and `pnpm test`. Commit the regenerated `action/dist/index.cjs` when the action changes. Update `action/dist/THIRD_PARTY_LICENSES.txt` when bundled dependencies change.
