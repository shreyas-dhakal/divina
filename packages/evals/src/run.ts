import { appendFile, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { evaluateCorpus } from "./corpus.js";
import type { Decision } from "./corpus.js";
import { allPairsFailures, countOutcomes, score, thresholdFailures } from "./metrics.js";
import type { AllPairsThresholds, Thresholds } from "./metrics.js";

const packageRoot = new URL("../", import.meta.url);
const total = (decisions: Decision[]) => {
  const counts = countOutcomes(decisions.map((decision) => decision.outcome));
  return { counts, scores: score(counts) };
};

function summarize(decisions: Decision[]) {
  const groups = new Map<string, Decision[]>();
  for (const decision of decisions) {
    const id = `${decision.repo}/${decision.promiseId}`;
    const group = groups.get(id) ?? [];
    group.push(decision);
    groups.set(id, group);
  }
  return {
    overall: total(decisions),
    perPromise: Object.fromEntries([...groups].map(([id, items]) => [id, total(items)])),
  };
}

const percent = (value: number | null) => value === null ? "n/a" : `${(value * 100).toFixed(2)}%`;
const tableHeader = [
  "| Scope | TP | FP | FN | TN | Precision | Recall | False-alarm rate |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
];

function row(label: string, { counts, scores }: ReturnType<typeof total>) {
  const { tp, fp, fn, tn } = counts;
  return `| ${label} | ${tp} | ${fp} | ${fn} | ${tn} | ${percent(scores.precision)} | ${percent(scores.recall)} | ${percent(scores.falseAlarmRate)} |`;
}

function code(value: string) {
  return `<code>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</code>`;
}

function diagnostic(decision: Decision) {
  const { repo, diff, note, promiseId, knownGap, expected, configuredAnchors, reasons } = decision;
  const kind = decision.outcome === "fp" ? "False alarm" : "Miss";
  const path = `corpus/${repo}/${diff}`;
  const gap = knownGap ? ` ([known-gap](FINDINGS.md#${knownGap}))` : "";
  const lines = [`- **${kind} · ${repo}/${promiseId}** · [${diff}](${path})${gap}. ${note}`];
  if (expected) {
    lines.push(`  - Expected change in ${code(expected.path)} · ${code(expected.line)}`);
    lines.push(`  - Configured anchors · ${code(JSON.stringify(configuredAnchors ?? {}))}`);
  }
  for (const reason of reasons) {
    const evidence = reason.line === undefined ? "file-path match" : code(reason.line);
    lines.push(`  - ${reason.kind} ${code(reason.anchor)} in ${code(reason.path)} · ${evidence}`);
  }
  for (const file of decision.fileChanges ?? []) {
    for (const line of file.removed) lines.push(`  - Removed from ${code(file.path)} · ${code(line)}`);
    for (const line of file.added) lines.push(`  - Added to ${code(file.path)} · ${code(line)}`);
  }
  return lines.join("\n");
}

/** `DIVINA_EVAL_HEADINGS=include`: print all-pairs scores with hunk-heading matching forced on. Writes nothing. */
async function headingsVariant() {
  const { decisions } = await evaluateCorpus(fileURLToPath(new URL("corpus/", packageRoot)), { forceHeadings: true });
  console.log(["Hunk-heading opt-in forced on for every promise (not gated, nothing written)", "", ...tableHeader, row("Overall (all pairs)", total(decisions))].join("\n"));
}

async function main() {
  if (process.env.DIVINA_EVAL_HEADINGS === "include") return headingsVariant();
  const raw: unknown = JSON.parse(await readFile(new URL("thresholds.json", packageRoot), "utf8"));
  const ratio = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
  const rawAll = raw && typeof raw === "object" && "allPairs" in raw ? raw.allPairs : undefined;
  if (!raw || typeof raw !== "object" || !("precision" in raw) || !("recall" in raw)
    || !ratio(raw.precision) || !ratio(raw.recall)) {
    throw new Error("thresholds.json requires precision and recall between 0 and 1");
  }
  if (!rawAll || typeof rawAll !== "object" || !("precision" in rawAll) || !("recall" in rawAll) || !("falseAlarmRate" in rawAll)
    || !ratio(rawAll.precision) || !ratio(rawAll.recall) || !ratio(rawAll.falseAlarmRate)) {
    throw new Error("thresholds.json requires allPairs.precision, allPairs.recall and allPairs.falseAlarmRate between 0 and 1");
  }
  const thresholds: Thresholds = { precision: raw.precision, recall: raw.recall };
  const allThresholds: AllPairsThresholds = { precision: rawAll.precision, recall: rawAll.recall, falseAlarmRate: rawAll.falseAlarmRate };
  const { repoCount, fixtureCount, decisions } = await evaluateCorpus(fileURLToPath(new URL("corpus/", packageRoot)));
  const gatedDecisions = decisions.filter((item) => item.knownGap === undefined);
  const all = summarize(decisions);
  const gated = summarize(gatedDecisions);
  const failures = thresholdFailures(gated.overall.scores, thresholds);
  const allFailures = allPairsFailures(all.overall.scores, allThresholds);
  const mismatches = decisions.filter((item) => item.outcome === "fp" || item.outcome === "fn");
  const resolved = decisions.filter((item) => item.knownGap && (item.outcome === "tp" || item.outcome === "tn"));
  const knownGapCount = decisions.length - gatedDecisions.length;
  const summary = [
    "# Detector accuracy benchmark",
    "",
    `${repoCount} synthetic repositories · ${fixtureCount} diffs · ${decisions.length} promise/diff pairs`,
    "",
    ...tableHeader,
    row("Overall (all pairs)", all.overall),
    row("Overall (thresholded pairs)", gated.overall),
    "",
    `**Threshold gate ${failures.length ? "failed" : "passed"}** · minimum precision ${percent(thresholds.precision)} · minimum recall ${percent(thresholds.recall)}`,
    ...(failures.length ? [`Metrics below threshold or undefined · ${failures.join(", ")}`] : []),
    `**All-pairs gate ${allFailures.length ? "failed" : "passed"}** · minimum precision ${percent(allThresholds.precision)} · minimum recall ${percent(allThresholds.recall)} · maximum false-alarm rate ${percent(allThresholds.falseAlarmRate)}`,
    ...(allFailures.length ? [`All-pairs metrics outside threshold or undefined · ${allFailures.join(", ")}`] : []),
    "",
    `${knownGapCount} marked pairs excluded from the gate · ${resolved.length} now correct · ${gated.overall.counts.fp + gated.overall.counts.fn} mismatches in thresholded pairs`,
  ];
  const report = [
    ...summary,
    "",
    "Overall scores pool counts across all promise/diff pairs in the selected set. False-alarm rate is FP / (FP + TN).",
    "",
    "## Per-promise scores (all pairs)",
    "",
    ...tableHeader,
    ...Object.entries(all.perPromise).map(([id, stats]) => row(id, stats)),
    "",
    "## Misses and false alarms (all pairs)",
    "",
    ...(mismatches.length ? mismatches.map(diagnostic) : ["None."]),
    "",
    "## Known gaps now correct",
    "",
    ...(resolved.length ? resolved.map((item) => `- [${item.repo}/${item.diff}](corpus/${item.repo}/${item.diff}) · ${item.promiseId} · [${item.knownGap}](FINDINGS.md#${item.knownGap})`) : ["None."]),
    "",
  ];
  const json = {
    repoCount,
    fixtureCount,
    thresholds,
    allThresholds,
    failures,
    allFailures,
    all,
    gated,
    decisions,
  };
  await writeFile(new URL("REPORT.md", packageRoot), report.join("\n"));
  await writeFile(new URL("report.json", packageRoot), JSON.stringify(json, null, 2) + "\n");
  const jobSummary = process.env.GITHUB_STEP_SUMMARY;
  if (jobSummary) await appendFile(jobSummary, summary.join("\n") + "\n");
  console.log(summary.join("\n"));
  if (failures.length || allFailures.length) process.exitCode = 1;
}

await main();
