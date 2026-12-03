# PROMISES.md format (v0)

`PROMISES.md` lists what your software has promised customers and regulators, and which code those promises live in. Divina's detector reads it, and your coding agent reads the results through MCP.

Version 0 is implemented in the parser, validator and serializer. The hosted API reports the separate format version as `X-Divina-Format: 0`. Expect additive changes until the format is declared stable.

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
| `source` | yes | Where it comes from, such as a clause, contract, call or ticket. Local check output cites this. |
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

The detector decides which promises a change *touches*. Your agent then decides whether the change *breaks* one. Anchors are how the detector knows. Any matching anchor makes the promise touched, and each finding says which anchor matched, the path, and the changed line when applicable.

| Anchor | Matches |
| --- | --- |
| `files` | Globs against changed file paths (`src/billing/**`, `**/*.yml`). Dotfiles included. |
| `symbols` | Function, class or variable names, as whole words in changed lines. |
| `keys` | Config or feature-flag keys, as whole words in changed lines. |
| `literals` | Values in code, with optional constraints (below). |
| `ignore` | Globs excluded from every anchor of this promise (tests, fixtures, generated files). |
| `comments` | `include` lets `symbols`, `keys` and `literals` match lines that are only a comment. Off by default; see below. |
| `headings` | `include` lets `symbols` also match the function heading git prints after a hunk's `@@`. Off by default; see below. |
| `confirmed` | `true` once a human has reviewed anchors an agent proposed. Informational. |

**Glob limits.** Globs (`files`, `ignore`, and the `in` of a literal) are checked when the file is parsed, because a PROMISES.md edit can arrive in a pull request and a pathological glob makes matching take unbounded time. A glob is rejected, with an error naming the line, if it is longer than 512 characters, has more than 3 `*` in one path segment, more than 2 `**` segments, more than 8 `{}` or `()` groups in all, or a `*` or nested group inside `( )` (an extglob such as `+(a*)`). Ordinary globs like `src/**/*.test.*` are far inside these limits. Changed paths with a segment over 255 characters, or over 4096 characters in all, are never matched by a glob.

Changed lines means both added and removed lines, so deleting `30` counts as touching a promise about 30.

Two kinds of change are ignored by `symbols`, `keys` and `literals` (never by `files`):

- **Whitespace-only edits.** A removed line and an added line in the same change block that are identical after collapsing runs of whitespace and trimming are not a change. Whitespace inside a quoted string is never collapsed, so `"a b"` → `"a  b"` still counts. In YAML, Python and Makefile files leading whitespace is kept exactly (indentation and tabs are meaningful there), so re-indenting still counts. If lines were only reordered, nothing is cancelled.
- **Comment-only lines.** A changed line whose whole trimmed text is a comment (`//`, `#`, `--`, `;`, `/* ... */`, `<!-- ... -->`, chosen by file extension) is skipped. A line with any code on it, including a trailing comment or a comment marker inside a string, still matches. Tool directives (`#!` shebangs, `// eslint-...`, `// @ts-...`, `//go:...`, `# noqa`, `# type:`, source-map comments) count as code. Unknown file types and Markdown `#` headings are never treated as comments. Lines in the middle of a block comment are skipped only when the opener is in the same diff block; a bare `* text` line is not assumed to be a comment, because it could be a continued multiplication. When unsure, Divina flags.

When the comment text is itself contractual (a licence header, a legal notice in a source file), opt back in:

```markdown
- anchors:
  - literals: `Licensed under the Acme Terms` in src/**
  - comments: include
```

By default `symbols` match only changed lines. A change inside a long function, with the declaration above the hunk, therefore does not touch a promise anchored on that function's name. `headings: include` also matches the hunk heading, and a heading match is reported as `via: "hunk-heading"`. It is opt-in because the heading is the nearest preceding definition, not necessarily the one enclosing the change, so edits just after or just below the anchored function match too. On the project's own benchmark it recovered 8 misses and added 16 false alarms (see [the benchmark findings](../packages/evals/FINDINGS.md)). Turn it on for a promise whose enforcement lives in one large function. Hunks that only change whitespace or comments never trigger it.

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
- Prefer a dedicated key or symbol over a number. When you need a numeric literal, put it in a policy file with `in` and a `near` word that is specific to the setting, not to the domain (a `refund` word also matches `refundIconWidth`).
- Use whole-file `files` anchors only for files where any edit deserves review. They fire on every change in the file, including a comment or an editor modeline. For a single setting in a shared file, anchor the exact `keys` entry instead.
- Add `ignore` for tests and fixtures, which mention every number.
- `suggest_anchors` follows this guidance: it withholds a literal that also matches an unrelated line, and a whole-file anchor for a file with lines unrelated to the promise, and says why in its warnings. Anchors you already wrote are kept.
- Let the agent propose anchors (MCP tool `suggest_anchors`), then preview and approve the local edit with [`divina anchors apply`](../packages/cli/README.md). Set `confirmed: true` after reviewing the resulting anchors.

## Legacy JSON

The local file reader treats `.md` and `.markdown` as Markdown regardless of case. Other extensions select a legacy JSON array of promise records. Use `PROMISES.md` for new projects.
