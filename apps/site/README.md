# @divina/site

The public landing page for Divina (`/`) and a docs page (`/docs`). Next.js and shadcn/ui (base-nova, same preset and tokens as `apps/web`).

- `/`: positioning, problem, how it works, an illustrative finding (labelled as such), the `PROMISES.md` format, a real `divina check` transcript, quick start, a status section, free and planned paid tiers, FAQ, and a "Join the pilot" link. The pilot link opens a pre-filled GitHub issue; the site has no form and collects nothing.
- `/docs`: renders `docs/quickstart.md` and `docs/promises-format.md` from the repo at build time (react-markdown + remark-gfm, no raw HTML, links rewritten by `lib/docs.ts`). The docs are not duplicated.
- Server components only, `next/font` fonts, a small theme toggle is the only client code. Sitemap, robots and OG tags included.

The terminal transcript in `lib/content.ts` was captured from the built CLI in a scratch repo; the finding example is from the concept and is illustrative. The landing-page status copy in `lib/content.ts` predates the hosted implementation. See the [root README](../../README.md) for current status.

## Run

```sh
pnpm install
pnpm --filter @divina/site dev                         # http://localhost:3000
pnpm --filter @divina/site build && pnpm --filter @divina/site start
pnpm --filter @divina/site test
```

`NEXT_PUBLIC_SITE_URL` sets the public origin for metadata, sitemap and robots (see `.env.example`). `DIVINA_DOCS_DIR` overrides the docs directory (default `../../docs`, relative to `apps/site`). Build with the repo checkout present: the docs are read from it.
