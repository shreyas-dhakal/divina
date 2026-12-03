import { describe, expect, it } from "vitest";
import { countOutcomes, outcome, score, thresholdFailures, allPairsFailures } from "../src/metrics.js";

describe("detector metrics", () => {
  it("classifies each promise and diff pair", () => {
    expect(outcome(true, true)).toBe("tp");
    expect(outcome(false, true)).toBe("fp");
    expect(outcome(true, false)).toBe("fn");
    expect(outcome(false, false)).toBe("tn");
  });

  it("uses different denominators for precision, recall and false-alarm rate", () => {
    const counts = countOutcomes(["tp", "tp", "fp", "fn", "fn", "tn", "tn", "tn", "tn"]);
    expect(counts).toEqual({ tp: 2, fp: 1, fn: 2, tn: 4 });
    expect(score(counts)).toEqual({ precision: 2 / 3, recall: 1 / 2, falseAlarmRate: 1 / 5 });
  });

  it("marks zero denominators as undefined", () => {
    expect(score(countOutcomes(["tn"]))).toEqual({ precision: null, recall: null, falseAlarmRate: 0 });
    expect(score(countOutcomes(["fn"]))).toEqual({ precision: null, recall: 0, falseAlarmRate: null });
  });

  it("fails undefined or below-threshold scores and accepts equality", () => {
    const thresholds = { precision: 0.75, recall: 0.8 };
    expect(thresholdFailures({ precision: 0.75, recall: 0.8, falseAlarmRate: 0 }, thresholds)).toEqual([]);
    expect(thresholdFailures({ precision: 0.74, recall: null, falseAlarmRate: 0 }, thresholds))
      .toEqual(["precision", "recall"]);
  });

  it("enforces all-pairs floors and a false-alarm ceiling", () => {
    const t = { precision: 0.7, recall: 0.8, falseAlarmRate: 0.2 };
    expect(allPairsFailures({ precision: 0.7, recall: 0.8, falseAlarmRate: 0.2 }, t)).toEqual([]);
    expect(allPairsFailures({ precision: 0.69, recall: 0.79, falseAlarmRate: 0.21 }, t))
      .toEqual(["precision", "recall", "falseAlarmRate"]);
    expect(allPairsFailures({ precision: null, recall: null, falseAlarmRate: null }, t))
      .toEqual(["precision", "recall", "falseAlarmRate"]);
  });
});
