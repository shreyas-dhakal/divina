# @divina/core

The `PromiseStore` interface, the local store that reads `PROMISES.md`, a unified-diff parser and the deterministic detector. The MCP server, CLI and GitHub Action are built on it. No model calls.

> Not on npm yet; build from a checkout with `pnpm build` at the repo root.

## Exports

| Export | What it is |
| --- | --- |
| `PromiseStore` | `list()` and `get(id)`. Everything reads promises through this; a hosted store is planned, not built. |
| `LocalStore`, `createLocalStore(path?)` | `PromiseStore` over a promises file (default `PROMISES.md`, see `DEFAULT_PROMISES_PATH`). Re-reads the file on each call; throws, listing every error, if the file is invalid. |
| `readPromisesFile(path?)` | Reads and validates a file, returning `{ promises, errors }` with `path:line: message` errors. |
| `parseUnifiedDiff(patch)` | `git diff` output to a `Diff` (`files` with `path`, `added`, `removed`). |
| `detect(promises, diff)` | Which promises the diff touches, as `Match[]` (`promiseId`, `reasons`). |
| `promisesForFiles(promises, paths)` | The same, for files you are about to edit (file anchors only; there is no diff yet). |
| `Diff`, `DiffFile`, `Match`, `MatchReason`, `MatchReasonKind`, `PromiseRecord` | Types. A reason has `kind` (`file`, `symbol`, `key`, `literal`), the matching `anchor`, `path` and, where relevant, the changed `line`. |
| `validatePromiseRecord` | Re-exported from `@divina/spec`. |

The detector says a promise is *touched* and why; it does not say whether it is broken. That is for the coding agent.

## Example

```ts
import { createLocalStore, detect, parseUnifiedDiff, promisesForFiles } from "@divina/core";

const promises = await createLocalStore("PROMISES.md").list();

const diff = parseUnifiedDiff(`--- a/src/billing/refunds/policy.ts
+++ b/src/billing/refunds/policy.ts
@@ -1 +1 @@
-export const refundWindowDays = 30;
+export const refundWindowDays = 14;
`);

detect(promises, diff);
// [{ promiseId: "refund-window-annual", reasons: [
//   { kind: "file",    anchor: "src/billing/refunds/**", path: "src/billing/refunds/policy.ts" },
//   { kind: "symbol",  anchor: "refundWindowDays", path: "...", line: "export const refundWindowDays = 14;" },
//   ... ] }]

promisesForFiles(promises, ["src/billing/refunds/policy.ts"]);
// [{ promiseId: "refund-window-annual", reasons: [{ kind: "file", ... }] }]
```

(Output shown for the refund promise in the [quick start](../../docs/quickstart.md).)

## Suggest anchors

`suggestAnchors(promise, repo, options?)` returns candidates for review, with
one-based evidence line numbers. Existing anchor lists are retained and new
entries are ranked after them. A matching key and value on the same line outrank
a key by itself. When the promise has no structured value, two words from its
text or scope can suggest a file.

New literals are scoped to a directory or file. The detector counts unrelated
lines the proposed literal would also match, and the helper warns above
`maxUnrelatedLiteralMatches` (default 10). `maxSuggestions` caps new entries
per anchor list (default 10). Review the evidence and warnings before confirming.

Use `createFsRepoReader(root)` to scan a working tree. It applies root and nested
`.gitignore` rules and skips symlinks, `.git`, `node_modules`, `dist`,
binary files and files over 256 KiB by default. An in-memory reader works too.

```ts
import { suggestAnchors } from "@divina/core";

const path = "src/billing/policy.ts";
const result = await suggestAnchors(
  {
    id: "annual-refund",
    promise: "Annual plans have a 30-day refund window.",
    value: { refund_window_days: 30 },
    source: "Terms §4.2",
    severity: "review",
  },
  {
    listFiles: () => [path],
    readFile: () => "export const refundWindowDays = 30;",
  },
);
```

```json
{
  "files": ["src/billing/policy.ts"],
  "symbols": ["refundWindowDays"],
  "keys": [],
  "literals": ["30 near refund|window in src/billing/**"],
  "ignore": [],
  "evidence": [
    {
      "anchor": "src/billing/policy.ts",
      "path": "src/billing/policy.ts",
      "line": 1,
      "why": "Value key refundWindowDays and value 30 on the same line"
    },
    {
      "anchor": "refundWindowDays",
      "path": "src/billing/policy.ts",
      "line": 1,
      "why": "Value key refundWindowDays and value 30 on the same line"
    },
    {
      "anchor": "30 near refund|window in src/billing/**",
      "path": "src/billing/policy.ts",
      "line": 1,
      "why": "Value key refundWindowDays and value 30 on the same line"
    }
  ],
  "warnings": []
}
```
