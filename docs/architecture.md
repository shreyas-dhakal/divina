# Architecture

```
coding agent ──MCP──> divina MCP server ──> PromiseStore ──┬─ LocalStore (PROMISES.md)
     ▲                       │                              └─ RemoteStore (hosted, later)
     │ skill: when/how       └──> detector (diff + anchors -> touched promises)
     └────────── CI action: runs detector, comments on the PR
```

## PromiseStore: one interface, two backends

Everything in Divina reads promises through a `PromiseStore` (defined in `packages/core`):

```ts
interface PromiseStore {
  list(): Promise<PromiseRecord[]>;
  get(id: string): Promise<PromiseRecord | undefined>;
}
```

- **`LocalStore`** (now): reads promises from a `PROMISES.md` in the repo. Free, open source.
- **`RemoteStore`** (later): reads from a hosted server where a company keeps its promises. It exposes the same MCP tools.

The MCP server, CLI and action only see the interface, so moving from local to hosted is a config change, not a migration. The `PROMISES.md` format ([v0](promises-format.md)) is parsed in `packages/spec`; code outside it depends only on the `PromiseRecord` type. `RemoteStore` is planned and not built.

## Detector decides relevance; the agent decides violation

The work is split on purpose.

**The detector** is deterministic and uses no LLM. Given promises and a diff, it returns which promises the change touches and why:

```ts
type Detect = (promises: PromiseRecord[], diff: Diff) => Match[];
type PromisesForFiles = (promises: PromiseRecord[], paths: string[]) => Match[];
```

A promise is touched when the diff matches one of its anchors: a file glob, a symbol, a config key or a literal value. Each `Match` carries reasons (the anchor that matched, the path, and the changed line where applicable). It does not say whether the promise is broken.

**The coding agent** judges. For each touched promise it decides whether the change breaks it, and:

- if the code is wrong, it fixes it;
- if the promise itself conflicts with a new decision, it does not "fix" anything: it stops, names the owner and escalates;
- it cites the source of every claim.

The skill tells the agent when to call the tools: `promises_for_files` before editing, `promises_for_diff` after.

## Flagging

The CI action runs the detector on the PR and comments with touched promises, reasons, source and owner. It flags by default. A promise with `severity: block` and `enforce: true` fails the check until acknowledged. No model is involved.
