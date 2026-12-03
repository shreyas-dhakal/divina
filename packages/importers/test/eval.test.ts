import { describe, expect, it } from "vitest";
import { FAKE_BANNER } from "../src/eval/cli.js";
import { formatReport, loadLabelled, loadRecorded, runEval } from "../src/eval/run.js";
import { RecordedModelClient } from "../src/recorded.js";

describe("fixtures", () => {
  const docs = loadLabelled();
  it("has at least 5 documents covering the required kinds", () => {
    expect(docs.length).toBeGreaterThanOrEqual(5);
    expect(docs.map((d) => d.doc.id)).toEqual(expect.arrayContaining(["tos", "sla", "dpa", "support", "call"]));
  });
  it("every hand label is verbatim in its document", () => {
    for (const { doc, expected } of docs) for (const q of expected) expect(doc.text, `${doc.id}: ${q}`).toContain(q);
  });
});

describe("eval harness with the fake client", () => {
  it("is deterministic and reports per-document and overall recall/precision", async () => {
    const report = await runEval(new RecordedModelClient(loadRecorded()));
    expect(report.perDocument.map((d) => [d.documentId, d.expected, d.truePositives, d.candidates])).toEqual([
      ["tos", 6, 5, 6],
      ["sla", 6, 6, 6],
      ["dpa", 5, 4, 4],
      ["support", 3, 2, 3],
      ["call", 3, 3, 4],
    ]);
    expect(report.overall).toMatchObject({ expected: 23, candidates: 23, truePositives: 20 });
    expect(report.overall.recall).toBeCloseTo(20 / 23);
    const text = formatReport(report, FAKE_BANNER);
    expect(text).toContain("say NOTHING about real model accuracy");
    expect(text).toContain("OVERALL");
  });

  it("the fabricated quote in the recording is caught by the guard", async () => {
    const report = await runEval(new RecordedModelClient(loadRecorded()));
    expect(report.perDocument.find((d) => d.documentId === "tos")!.rejected).toBe(1);
  });

  it("an empty client scores zero recall", async () => {
    const report = await runEval(new RecordedModelClient({}));
    expect(report.overall.recall).toBe(0);
  });
});
