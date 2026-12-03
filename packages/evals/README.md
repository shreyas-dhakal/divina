# Detector accuracy benchmark

From the workspace root, build core and the runner, then run the benchmark.

```sh
pnpm --filter @divina/evals... run build
pnpm --filter @divina/evals run eval
```

The runner loads each synthetic repository's `PROMISES.md` through core's local store and runs `detect` on every patch via `parseUnifiedDiff`. It regenerates [REPORT.md](REPORT.md) and writes a local `report.json` with individual decisions, evidence and metrics. It also writes the overall table and threshold status to the GitHub Actions job summary. See [FINDINGS.md](FINDINGS.md) for the current detector gaps.

## Fixture labels

Each directory under `corpus/` represents a synthetic repository. Each unified diff represents an independent change. Its entry in `labels.json` names the patch, explains its intent and maps each expected touched promise ID to a changed path and line. An empty `expected` object means no promise should be touched.

An expected touch means the change merits reviewing the commitment, even if it preserves the published value. Moving a policy constant and renaming a live key merit review. Changing a test stub, unrelated UI value or indentation that preserves YAML semantics does not. The corpus deliberately repeats failure modes across domains and includes domain-specific changes, so its aggregate rates describe these fixtures only.

A `known-gap` map identifies the affected promise IDs and links each to a finding by heading slug. Only those promise/diff pairs are excluded from the threshold calculation. Every other promise on the same diff remains gated. All pairs appear in the full results, and the report calls out marked pairs that now pass so they can return to the gate after review.

## Scoring and thresholds

Each promise/diff pair contributes one TP (correct touch), FP (false alarm), FN (miss), or TN (correct silence). A promise can contribute at most once per diff even when several anchors match. Overall scores pool pair counts across the corpus.

- Precision is TP / (TP + FP).
- Recall is TP / (TP + FN).
- False-alarm rate is FP / (FP + TN).

A zero denominator is reported as `n/a` in Markdown and `null` in JSON. Undefined gated precision or recall fails the run. Findings and metrics are written before the threshold exit.

The initial thresholded baseline is 72 TP and 168 TN, with 100% precision and recall. [thresholds.json](thresholds.json) sets both floors to 99%, one percentage point below baseline. At this corpus size even one additional false alarm (72/73 precision) or one miss (71/72 recall) drops below the floor. Use the full-corpus rates to track detector quality and the thresholded rates to catch regressions outside documented gaps.
