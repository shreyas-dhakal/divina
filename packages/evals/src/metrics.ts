export interface Counts {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
}

export type Outcome = keyof Counts;
export type Thresholds = Record<"precision" | "recall", number>;

export interface Scores {
  precision: number | null;
  recall: number | null;
  falseAlarmRate: number | null;
}

export function outcome(expected: boolean, detected: boolean): Outcome {
  if (detected) return expected ? "tp" : "fp";
  return expected ? "fn" : "tn";
}

export function countOutcomes(outcomes: Iterable<Outcome>): Counts {
  const counts: Counts = { tp: 0, fp: 0, fn: 0, tn: 0 };
  for (const result of outcomes) counts[result]++;
  return counts;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

export function score({ tp, fp, fn, tn }: Counts): Scores {
  return {
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    falseAlarmRate: ratio(fp, fp + tn),
  };
}

export function thresholdFailures(scores: Scores, thresholds: Thresholds): (keyof Thresholds)[] {
  const metrics = ["precision", "recall"] as const;
  return metrics.filter((metric) => {
    const value = scores[metric];
    return value === null || value < thresholds[metric];
  });
}

/** Floors and ceiling for the all-pairs scores (known-gap pairs included). */
export interface AllPairsThresholds {
  precision: number;
  recall: number;
  /** Maximum tolerated false-alarm rate. */
  falseAlarmRate: number;
}

export function allPairsFailures(scores: Scores, thresholds: AllPairsThresholds): (keyof AllPairsThresholds)[] {
  const failures: (keyof AllPairsThresholds)[] = [];
  if (scores.precision === null || scores.precision < thresholds.precision) failures.push("precision");
  if (scores.recall === null || scores.recall < thresholds.recall) failures.push("recall");
  if (scores.falseAlarmRate === null || scores.falseAlarmRate > thresholds.falseAlarmRate) failures.push("falseAlarmRate");
  return failures;
}
