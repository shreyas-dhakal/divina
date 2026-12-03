# Detector accuracy findings

The ranked findings cover all 48 mismatched promise/diff pairs in the [baseline](REPORT.md). Ranking reflects the impact of a missed review or the likely source of recurring alert noise. The corpus repeats each pattern across domains, so the counts measure fixture coverage.

## Unchanged symbol context

**1 · Missed enforcement changes · 8 misses.** Changing a predicate inside a policy handler can silently remove an eligibility check. The symbol anchor `applyRefundWindowDays` appears in unchanged context, so the changed return expression produces no match. The refund policy should be touched. [Full fixture](corpus/billing-refunds/change-enforcement-body.diff)

```diff
 export function applyRefundWindowDays({ purchase, withinWindow }: { purchase: { isSettled: boolean; hasReceipt: boolean }; withinWindow: boolean }) {
-  return purchase.isSettled && withinWindow;
+  return purchase.hasReceipt && withinWindow;
 }
```

**Proposed fix.** Associate changed lines with the enclosing anchored definition wherever a language-aware parser can determine that scope. A hunk heading can be a low-cost hint where available. Generic matching against every context line would also flag edits to neighbouring definitions. The current public `Diff` drops unchanged context. Start with an opt-in local analysis path that has access to the raw patch and source. Adding context to the frozen public type would require a separate design decision.

## Literal substring collisions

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

**5 · File watches flag unrelated metadata · 8 false alarms.** A file anchor for `src/billing/secondary-policy.yml` fires when only its editor modeline changes. This follows the documented whole-file behavior and shows the cost of that anchor choice. [Full fixture](corpus/billing-refunds/secondary-file-metadata.diff)

```diff
 refund_settlement_days: 5
-# vim: set ts=2:
+# vim: set ts=4:
```

**Proposed fix.** Prefer the existing exact `refund_settlement_days` key anchor when authoring this promise. Offer whole-file anchors for files where any edit merits review and explain the broader matching behavior when suggesting them.
