# @divina/web

A read-only preview of the Divina web app: a promise catalogue and promise detail page, built with Next.js and shadcn/ui (base-nova style).

## What it is

- `/promises`: table of promises from a `PROMISES.md` file, with a severity filter and a text search (id, promise, source, owner). Shows severity, enforce flag, owner, source, scope, value and whether the anchors are confirmed.
- `/promises/[id]`: one promise, with its anchors. Literal anchors are shown as text, `near` words and `in` glob, parsed with `parseLiteralAnchor` from `@divina/spec`.
- Invalid files show the parser's `file:line` errors instead of a table.
- The sidebar lists the other screens from `docs/hosted/design.md` section 9 as disabled "coming soon" entries.

## What it is not

There is no server, login, database or editing. It reads one file from disk on each request using `parsePromisesMarkdown`. Findings, approvals, sources, reports, account counts and settings do not exist yet and show no data.

## Run it

From the repo root:

```sh
pnpm install
pnpm --filter @divina/spec build   # the app imports the built package
pnpm --filter @divina/web dev      # http://localhost:3000/promises
```

Production: `pnpm --filter @divina/web build && pnpm --filter @divina/web start`.

Tests: `pnpm --filter @divina/web test` (vitest, covers file loading, filtering and literal-anchor display).

## Configuration

`DIVINA_PROMISES` is the path to the PROMISES.md to read. Relative paths resolve from `apps/web`. The default is the repo's `examples/PROMISES.md`.
