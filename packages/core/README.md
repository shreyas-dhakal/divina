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
