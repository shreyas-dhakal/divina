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
| `token` | empty | Token with `promises:read`. Pass a secret: `${{ secrets.DIVINA_TOKEN }}`. It is registered as a secret in the log and never written to the comment. It sets `DIVINA_TOKEN`; if `divina.json` names another `remote.tokenEnv`, set that variable with `env:` instead. |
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

## Outputs

| Output | Description |
| --- | --- |
| `touched-count` | Number of distinct promises touched by the diff. |
| `blocking-count` | Number of touched promises with `severity: block` and `enforce: true`, regardless of the `fail-on-enforced` setting. |

## Development

From the repository root, run `pnpm build`, `pnpm typecheck` and `pnpm test`. Commit the regenerated `action/dist/index.cjs` when the action changes. Update `action/dist/THIRD_PARTY_LICENSES.txt` when bundled dependencies change.
