# PROMISES.md format (v0)

`PROMISES.md` lists what your software has promised customers and regulators, and which code those promises live in. Divina's detector reads it, and your coding agent reads the results through MCP.

The format is v0. Expect additive changes until it is declared stable.

## Shape

Each `## <id>` section is one promise. Fields are bullets of the form `- field: value`. Everything else in the file (title, prose, other bullets without a known field name pattern) is ignored, so write notes for humans freely. HTML comments are ignored too.

```markdown
# Promises

## refund-window-annual
Notes for humans can go here.
- promise: Annual plans can be refunded pro rata within 30 days
- value: refund_window_days = 30
- scope: plan = annual
- source: Terms of Service §4.2; Acme contract, clause 7.1
- severity: block
- enforce: true
- owner: legal
- anchors:
  - files: src/billing/**, src/refunds/**
  - symbols: refundWindowDays, REFUND_DAYS
  - keys: refund_window_days
  - literals: 30 near refund|window in src/billing/**
  - ignore: **/*.test.ts, fixtures/**
  - confirmed: true
```

## Fields

| Field | Required | Meaning |
| --- | --- | --- |
| heading `## id` | yes | Stable id. Lowercase letters, digits, `-`, `_`, `.`; starts with a letter or digit. |
| `promise` | yes | The promise in plain language. |
| `source` | yes | Where it comes from: a clause, contract, call or ticket. Every finding cites this. |
| `severity` | yes | `block` (contracts, compliance), `review`, or `info`. Only `block` promises can be enforced. |
| `owner` | no | Who decides when the promise itself must change (legal, product, ...). |
| `enforce` | no | `true` makes `divina check --fail-on-enforced` and the GitHub Action fail when this promise is touched. Only valid with `severity: block`. Default false: Divina flags, it does not block. |
| `value` | no | Structured values: `key = value, key2 = value2`. Numbers and `true`/`false` are typed. |
| `scope` | no | Who it applies to: `key = value` pairs, always strings. |
| `anchors` | no | Ties the promise to code. Nested bullets, below. A promise with no anchors never matches a diff. |

Unknown fields are errors, with a suggestion when it looks like a typo (`severty` → `severity`). A mistake never silently disables a promise: `divina validate` lists every problem with `file:line`, and the store refuses to load a file with errors.

## Lists

Lists are comma-separated. Wrap an item in backticks if it contains a comma: ``files: `src/{a,b}/**`, lib/**``.

## Anchors

The detector decides which promises a change *touches*. Your agent then decides whether the change *breaks* one. Anchors are how the detector knows. Any matching anchor makes the promise touched, and each finding says which anchor matched and on which line.

| Anchor | Matches |
| --- | --- |
| `files` | Globs against changed file paths (`src/billing/**`, `**/*.yml`). Dotfiles included. |
| `symbols` | Function, class or variable names, as whole words in changed lines. |
| `keys` | Config or feature-flag keys, as whole words in changed lines. |
| `literals` | Values in code, with optional constraints (below). |
| `ignore` | Globs excluded from every anchor of this promise (tests, fixtures, generated files). |
| `confirmed` | `true` once a human has reviewed anchors an agent proposed. Informational. |

Changed lines means both added and removed lines, so deleting `30` counts as touching a promise about 30.

"Whole word" means `30` matches `days: 30,` but not `130`, `30d` or `30.5`.

### Literal anchors

A bare `30` appears in almost every codebase, so literals take two optional constraints:

```
<text> [near <word>|<word>...] [in <glob>]
```

- `near refund|window`: the same changed line must also contain one of the words. Case-insensitive substring, so `refund` matches `REFUND_DAYS`.
- `in src/billing/**`: the match only counts in files matching the glob.

Examples:

```markdown
- literals: 30 near refund|window in src/billing/**, `grace period`
```

Rules:

- The text is one token. For several words, use backticks: `` `grace period` ``.
- Backticks also protect the words `near` and `in` and any commas or spaces: ``30 in `src/{a,b}/**` ``.
- A typo such as `30 nera refund` is an error, not a silently different anchor.

### Writing good anchors

- Prefer `files` plus `symbols`/`keys` when you can. They are precise.
- Constrain numeric literals with `near` and `in`. An unconstrained `30` will flag unrelated changes and teach people to ignore Divina.
- Add `ignore` for tests and fixtures, which mention every number.
- Let the agent propose anchors (MCP tool `suggest_anchors`), then confirm them once and set `confirmed: true`.

## Legacy JSON

A file whose name does not end in `.md` is read as a JSON array of the same fields (`anchors` as an object of arrays). It exists for older setups; new projects should use `PROMISES.md`.
