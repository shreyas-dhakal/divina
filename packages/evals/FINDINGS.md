# Detector accuracy findings

The ranked findings cover the 48 mismatched promise/diff pairs in the original baseline. Ranking reflects the impact of a missed review or the likely source of recurring alert noise. The corpus is synthetic and adversarial and repeats each pattern across domains, so the counts measure fixture coverage, not a prediction for real repositories.

## Status after detector precision v1

| Finding | Original | Now | State |
| --- | --- | --- | --- |
| 3 · Format-only changes | 16 false alarms | 0 | Fixed in `detect` |
| 4 · Comments as code | 8 false alarms | 0 | Fixed in `detect`; `comments: include` opts back in |
| 1 · Unchanged symbol context | 8 misses | 16 misses | Opt-in only (`headings: include`); see below. The 8 added misses are new `deep-body-change` fixtures the opt-in recovers |
| 2 · Literal collisions | 8 false alarms | 8 false alarms | Authoring problem. `suggestAnchors` no longer recommends the colliding literal |
| 5 · Whole-file anchors | 8 false alarms | 8 false alarms | Authoring problem. `suggestAnchors` no longer recommends such file anchors |

| All pairs | TP | FP | FN | TN | Precision | Recall | False-alarm rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline (144 diffs, 288 pairs) | 72 | 40 | 8 | 168 | 64.29% | 90.00% | 19.23% |
| Now (168 diffs, 336 pairs) | 72 | 16 | 16 | 232 | 81.82% | 81.82% | 6.45% |

The corpus gained 24 diffs (3 per repository: `deep-body-change`, `after-function-change`, `next-function-change`), so the two rows have different denominators. Recall fell because 8 of the new diffs are positives the default cannot catch, not because detection got worse. Like-for-like on the original 144 diffs (the new diffs add 8 FN and 40 TN), the detector now scores 72 TP / 16 FP / 8 FN / 192 TN: 81.82% precision, 90.00% recall, 7.69% false-alarm rate, against 64.29%, 90.00% and 19.23% at baseline. [REPORT.md](REPORT.md) lists every remaining pair.

## Unchanged symbol context

**Status: partly addressed, opt-in only (detector precision v1, step 3).** `parseUnifiedDiff` now keeps each hunk heading (`DiffFile.hunkHeadings`, `DiffFile.hunks[].heading`) and `detect` can match a symbol anchor against the heading of a hunk that has a real change, reported with `via: "hunk-heading"`. It is behind `anchors.headings: include`, not the default, because on this corpus it creates more false alarms than it fixes misses:

| Corpus run (336 pairs) | TP | FP | FN | TN | Precision | Recall | False-alarm rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Default (headings off) | 72 | 16 | 16 | 232 | 81.82% | 81.82% | 6.45% |
| `headings: include` on every promise (`DIVINA_EVAL_HEADINGS=include`) | 80 | 32 | 8 | 216 | 71.43% | 90.91% | 12.90% |

Turning it on recovers the 8 `deep-body-change` misses (real `git diff` output where the handler's declaration is above the hunk) and adds 16 false alarms from `after-function-change` and `next-function-change` (a hunk that starts after the handler, or inside the next function, is still headed by the handler). A hunk heading is git's *nearest preceding definition*, not the enclosing one. The original 8 `change-enforcement-body` misses stay: their hand-written hunks have no heading because the declaration is in the unchanged context lines, so a heading cannot help. All 16 pairs remain marked `known-gap`; the 16 new hard negatives are gated. Recall of the all-pairs set fell from 90% to 81.82% only because the 8 `deep-body-change` positives were added to the corpus, not because detection got worse.

**1 · Missed enforcement changes · 8 misses.** Changing a predicate inside a policy handler can silently remove an eligibility check. The symbol anchor `applyRefundWindowDays` appears in unchanged context, so the changed return expression produces no match. The refund policy should be touched. [Full fixture](corpus/billing-refunds/change-enforcement-body.diff)

```diff
 export function applyRefundWindowDays({ purchase, withinWindow }: { purchase: { isSettled: boolean; hasReceipt: boolean }; withinWindow: boolean }) {
-  return purchase.isSettled && withinWindow;
+  return purchase.hasReceipt && withinWindow;
 }
```

**Proposed fix.** Associate changed lines with the enclosing anchored definition wherever a language-aware parser can determine that scope. A hunk heading can be a low-cost hint where available. Generic matching against every context line would also flag edits to neighbouring definitions. The current public `Diff` drops unchanged context. Start with an opt-in local analysis path that has access to the raw patch and source. Adding context to the frozen public type would require a separate design decision.

## Literal substring collisions

**Status: guidance only (step 4).** Detection is unchanged by design; see the anchor-suggestion guard in `suggestAnchors` and [docs/promises-format.md](../../docs/promises-format.md).

**2 · Unrelated values trigger broad literal anchors · 8 false alarms.** The `30 near refund|policy in src/billing/**` anchor sees `refund` in an illustration identifier. The change has no effect on eligibility. [Full fixture](corpus/billing-refunds/literal-near-collision.diff)

```diff
-const refundIconWidth = 30;
+const refundIconWidth = 14;
```

**Proposed fix.** Prefer exact config keys or policy symbols when suggesting anchors. When a literal is needed, constrain it to a dedicated policy file or an unambiguous setting name. Consider an opt-in literal qualifier that requires the value and a full key or symbol in the same assignment. That would preserve the documented substring behavior of existing `near` anchors.

## Format-only changes

**Status: fixed (detector precision v1, step 1).** `detect` now drops removed/added line pairs that are identical after whitespace normalisation, in order and within one change block. Whitespace inside quoted strings, and leading indentation in YAML/Python/Makefile files, is never normalised. All 16 pairs now pass. The text below is the original finding.

**3 · Formatting churn repeats policy signals · 16 false alarms.** The key and literal anchors match both sides of a spacing-only edit. Both promises in the fixture remain unchanged. A formatter can repeat this pattern across a production config tree. [Full fixture](corpus/billing-refunds/format-only.diff)

```diff
-refund_window_days: 30
+refund_window_days:    30
```

**Proposed fix.** In supported config languages, suppress line matches when the paired old and new edits parse to the same values and preserve structure. Keep matches for altered YAML indentation, quoted values or block scalars when equality cannot be established.

## Comments as code

**Status: fixed (detector precision v1, step 2).** Whole-line comments are skipped by `symbols`, `keys` and `literals` unless the promise sets `comments: include`; `files` anchors are unchanged. All 8 pairs now pass. The text below is the original finding.

**4 · Comment corrections flag quoted policies · 8 false alarms.** Changed lines in comments match `refund_window_days` and the literal constraint even though the policy implementation is untouched. [Full fixture](corpus/billing-refunds/comments-only.diff)

```diff
-// refund_window_days: 30 used by the polciy loader.
+// refund_window_days: 30 used by the policy loader.
```

**Proposed fix.** Begin with language-aware recognition of standalone, non-directive comments in implementation files. Keep comment syntax inside strings, executable directives and any prose anchors where the text itself is contractual.

## Whole-file anchors

**Status: guidance only (step 4).** Detection is unchanged by design; see the anchor-suggestion guard in `suggestAnchors` and [docs/promises-format.md](../../docs/promises-format.md).

**5 · File watches flag unrelated metadata · 8 false alarms.** A file anchor for `src/billing/secondary-policy.yml` fires when only its editor modeline changes. This follows the documented whole-file behavior and shows the cost of that anchor choice. [Full fixture](corpus/billing-refunds/secondary-file-metadata.diff)

```diff
 refund_settlement_days: 5
-# vim: set ts=2:
+# vim: set ts=4:
```

**Proposed fix.** Prefer the existing exact `refund_settlement_days` key anchor when authoring this promise. Offer whole-file anchors for files where any edit merits review and explain the broader matching behavior when suggesting them.
