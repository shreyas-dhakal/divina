import type { Match, PromiseRecord } from "@getdivina/core";
import { describe, expect, it } from "vitest";
import { COMMENT_MARKER, createReport, renderComment } from "./report.js";

const firstReason = { kind: "file", anchor: "src/refunds/**", path: "src/refunds/trial.ts" } as const;
const secondReason = { kind: "symbol", anchor: "refund", path: "src/refunds.ts", line: "refund(14)" } as const;

const policy: PromiseRecord = {
  id: "refund-window",
  promise: "Allow refunds within 30 days",
  source: "Terms §4.2",
  severity: "block",
  owner: "legal",
};

describe("createReport", () => {
  it("fails only for enforced block-severity matches when enforcement is enabled", () => {
    const promises: PromiseRecord[] = [
      policy,
      { ...policy, id: "enforced", enforce: true },
      { ...policy, id: "review", severity: "review", enforce: true },
      { ...policy, id: "info", severity: "info", enforce: true },
      { ...policy, id: "untouched", enforce: true },
    ];
    const matches: Match[] = promises.slice(0, 4).map(({ id }) => ({
      promiseId: id,
      reasons: [firstReason],
    }));

    expect(createReport(promises, matches, true)).toMatchObject({
      touchedCount: 4, blockingCount: 1, shouldFail: true,
    });
    expect(createReport(promises, matches, false)).toMatchObject({
      touchedCount: 4, blockingCount: 1, shouldFail: false,
    });
    expect(createReport(promises, [matches[0]!, ...matches.slice(2)], true)).toMatchObject({
      touchedCount: 3, blockingCount: 0, shouldFail: false,
    });
  });

  it("groups multiple matches for a promise and retains their reasons", () => {
    const report = createReport([policy], [
      { promiseId: policy.id, reasons: [firstReason] },
      { promiseId: policy.id, reasons: [secondReason] },
    ], true);

    expect(report.touchedCount).toBe(1);
    expect(report.touched[0]?.reasons).toEqual([firstReason, secondReason]);
  });
});

describe("renderComment", () => {
  it("shows the promise and all relevant review details", () => {
    const report = createReport([policy], [{ promiseId: policy.id, reasons: [firstReason, secondReason] }], true);
    const body = renderComment(report);

    expect(body.startsWith(COMMENT_MARKER + "\n")).toBe(true);
    for (const value of ["refund-window", policy.promise, policy.source, "block", "legal",
      "file", "symbol", firstReason.path, secondReason.path, "refund"]) {
      expect(body).toContain(value);
    }
    expect(body).toContain("src/refunds/\\*\\*");
  });

  it("renders clean results and escapes HTML, Markdown links, and mentions from data", () => {
    expect(renderComment(createReport([], [], true))).toContain("No promises were touched.");
    const promise = { ...policy, owner: undefined, promise: "<img> [link](https://example.com) @team" };
    const body = renderComment(createReport([promise], [{ promiseId: policy.id, reasons: [] }], true));

    expect(body).toContain("Owner** · Unassigned");
    expect(body).toContain("&lt;img&gt;");
    expect(body).toContain("\\[link\\]\\(");
    expect(body).toContain("&#64;team");
  });
});
