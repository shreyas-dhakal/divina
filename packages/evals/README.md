# Detector accuracy benchmark

From the workspace root, build core and the runner, then run the benchmark.

```sh
pnpm --filter @getdivina/evals... run build
pnpm --filter @getdivina/evals run eval
```

The runner loads each synthetic repository's `PROMISES.md` through core's local store and runs `detect` on every patch via `parseUnifiedDiff`. It regenerates [REPORT.md](REPORT.md) and writes a local `report.json` with individual decisions, evidence and metrics. It also writes the overall table and threshold status to the GitHub Actions job summary. See [FINDINGS.md](FINDINGS.md) for the current detector gaps.

## Fixture labels

Each directory under `corpus/` represents a synthetic repository. Each unified diff represents an independent change. Its entry in `labels.json` names the patch, explains its intent and maps each expected touched promise ID to a changed path and line. An empty `expected` object means no promise should be touched.

An expected touch means the change merits reviewing the commitment, even if it preserves the published value. Moving a policy constant and renaming a live key merit review. Changing a test stub, unrelated UI value or indentation that preserves YAML semantics does not. The corpus deliberately repeats failure modes across domains and includes domain-specific changes, so its aggregate rates describe these fixtures only.

A `known-gap` map identifies the affected promise IDs and links each to a finding by heading slug. Only those promise/diff pairs are excluded from the threshold calculation. Every other promise on the same diff remains gated. All pairs appear in the full results, and the report calls out marked pairs that now pass so they can return to the gate after review.

## Snapshots and anchor suggestions

`corpus/<repo>/snapshot/` holds a small source tree for each synthetic repository, assembled from the old side of that repository's diffs, so `suggestAnchors` can run on realistic files. `test/suggest.test.ts` suggests anchors from scratch for each promise and checks that no whole-file anchor is offered for the shared or modeline files, and that applying the suggestions raises no alarm on the `literal-near-collision`, `secondary-file-metadata`, `comments-only` and `format-only` diffs. `deep-body-change`, `after-function-change` and `next-function-change` are real `git diff` output (with hunk headings) and measure the opt-in `headings: include` option: `DIVINA_EVAL_HEADINGS=include pnpm --filter @getdivina/evals run eval` prints all-pairs scores with it forced on for every promise and writes nothing.

## Scoring and thresholds

Each promise/diff pair contributes one TP (correct touch), FP (false alarm), FN (miss), or TN (correct silence). A promise can contribute at most once per diff even when several anchors match. Overall scores pool pair counts across the corpus.

- Precision is TP / (TP + FP).
- Recall is TP / (TP + FN).
- False-alarm rate is FP / (FP + TN).

A zero denominator is reported as `n/a` in Markdown and `null` in JSON. Undefined gated precision or recall fails the run. Findings and metrics are written before the threshold exit.

[thresholds.json](thresholds.json) sets two gates. The thresholded gate scores only pairs not marked `known-gap` and requires 99% precision and recall. The `allPairs` gate scores every pair, known gaps included, with floors for precision and recall and a ceiling for the false-alarm rate, each set just below the measured value so that a regression in the real number fails CI. When a detector change moves a number, re-run the eval, update the floors to the new measurement minus a small margin and say so in the PR. The floors are not a quality target: the corpus is synthetic and adversarial and its rates describe these fixtures only.
