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
| `promises-path` | `.divina/promises.json` | Path to the local promise store, relative to the checked-out workspace. |
| `fail-on-enforced` | `true` | Fail a check when a touched promise has both `severity: block` and `enforce: true`. Set to `false` for a flag-only workflow. |
| `comment-when-clean` | `false` | With `true`, publish a clean result and replace any previous findings. With `false`, clean runs leave comments alone. |

## Outputs

| Output | Description |
| --- | --- |
| `touched-count` | Number of distinct promises touched by the diff. |
| `blocking-count` | Number of touched promises with `severity: block` and `enforce: true`, regardless of the `fail-on-enforced` setting. |

## Development

From the repository root, run `pnpm build`, `pnpm typecheck` and `pnpm test`. Commit the regenerated `action/dist/index.cjs` when the action changes. Update `action/dist/THIRD_PARTY_LICENSES.txt` when bundled dependencies change.
