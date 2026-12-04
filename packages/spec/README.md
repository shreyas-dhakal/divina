# @getdivina/spec

The promise types and the `PROMISES.md` parser for [Divina](../../README.md). It has no runtime dependencies on the rest of Divina; everything that reads `PROMISES.md` goes through it. Format: [docs/promises-format.md](../../docs/promises-format.md) (v0, expect additive changes).

Published as [`@getdivina/spec`](https://www.npmjs.com/package/@getdivina/spec). Install: `npm install @getdivina/spec`. ESM only, Node.js 20 or newer.

## Exports

| Export | What it is |
| --- | --- |
| `PromiseRecord`, `Anchors`, `Severity` | Types: a promise (`id`, `promise`, `source`, `severity`, optional `owner`, `value`, `scope`, `anchors`, `enforce`), its anchors (`files`, `symbols`, `keys`, `literals`, `ignore`, `comments`, `headings`, `confirmed`), and `"block" \| "review" \| "info"`. |
| `parsePromisesMarkdown(text)` | Parses `PROMISES.md` text into `{ promises, errors }`. Collects every error with its 1-based `line` instead of stopping at the first. |
| `parseLiteralAnchor(raw)` | Parses one literal anchor, `<text> [near a\|b] [in <glob>]`, into `{ text, near, in? }`. Throws on a malformed anchor. |
| `splitList(value)` | Splits a comma-separated list, keeping commas inside backticks. |
| `validatePromiseRecord(raw, where?)` | Validates an unknown value (e.g. legacy JSON) as a `PromiseRecord`; throws on the first problem. |

## Example

```ts
import { parsePromisesMarkdown, parseLiteralAnchor } from "@getdivina/spec";

const { promises, errors } = parsePromisesMarkdown(`## refund-window
- promise: Refunds within 30 days
- source: Terms §4.2
- severity: block
- anchors:
  - symbols: refundWindowDays
  - literals: 30 near refund|window in src/billing/**
`);

errors; // []
promises[0].anchors;
// { symbols: ["refundWindowDays"], literals: ["30 near refund|window in src/billing/**"] }

parseLiteralAnchor("30 near refund|window in src/billing/**");
// { text: "30", near: ["refund", "window"], in: "src/billing/**" }
```

A mistake is reported, never ignored: `- severty: block` yields `{ line: 3, message: 'unknown field "severty" in "x". Did you mean "severity"?' }`.
