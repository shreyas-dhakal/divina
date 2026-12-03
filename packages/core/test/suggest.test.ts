import { parseLiteralAnchor, type PromiseRecord } from "@divina/spec";
import { describe, expect, it } from "vitest";
import { detect, suggestAnchors, validatePromiseRecord, type RepoReader } from "../src/index.js";

const refund: PromiseRecord = {
  id: "annual-refund",
  promise: "Annual refunds are available within the refund window.",
  value: { refund_window_days: 30 },
  scope: { plan: "annual" },
  severity: "review",
  source: "Terms §4.2",
};

function repo(files: Record<string, string>): RepoReader {
  return { listFiles: () => Object.keys(files), readFile: (path) => files[path] };
}

describe("suggestAnchors", () => {
  it("ranks same-line evidence first and keeps existing anchors once", async () => {
    const promise = {
      ...refund,
      anchors: { symbols: ["refundWindowDays"], files: ["src/legacy.ts"], confirmed: true },
    };
    const files = {
      "src/a.ts": "return refundWindowDays;",
      "src/billing/settings.yml": "refund_window_days: 30",
      "src/billing/policy.ts": "\nexport const refundWindowDays = 30;",
      "src/billing/annual.ts": "export const REFUND_WINDOW_DAYS = 30;",
      "src/billing/types.ts": "export const RefundWindowDays = 30;",
      "src/legacy.ts": "const legacy = true;",
      "src/other.ts": "const prefixed_refund_window_days = 30;",
      "tests/refund.test.ts": "expect(refundWindowDays).toBe(30);",
      "test/fixtures/refund.json": '{"refund_window_days": 30}',
    };
    const result = await suggestAnchors(promise, repo(files));
    expect(result).toEqual(await suggestAnchors(promise, repo(Object.fromEntries(Object.entries(files).reverse()))));
    expect(result.files).toEqual([
      "src/legacy.ts", "src/billing/annual.ts", "src/billing/policy.ts", "src/billing/settings.yml",
      "src/billing/types.ts", "src/a.ts",
    ]);
    expect(result.keys).toEqual(["refund_window_days"]);
    expect(result.symbols).toEqual(["refundWindowDays", "REFUND_WINDOW_DAYS", "RefundWindowDays"]);
    expect(result.literals).toEqual(["30 near refund|window in src/billing/**"]);
    expect(result.ignore).toContain("**/fixtures/**");
    expect(result.ignore).toContain("**/tests/**");
    expect(result).not.toHaveProperty("confirmed");
    expect(result.evidence).toContainEqual({
      anchor: "src/billing/policy.ts", path: "src/billing/policy.ts", line: 2,
      why: expect.stringContaining("refundWindowDays"),
    });

    const { files: paths, symbols, keys, literals, ignore, evidence } = result;
    const merged = validatePromiseRecord({
      ...promise,
      anchors: { ...promise.anchors, files: paths, symbols, keys, literals, ignore },
    });
    for (const anchor of [...paths, ...symbols, ...keys, ...literals, ...ignore]) {
      if (anchor !== "src/legacy.ts") expect(evidence.some((entry) => entry.anchor === anchor)).toBe(true);
    }
    const diff = { files: Object.entries(files).map(([path, content]) => ({
      path, added: content.split("\n"), removed: [],
    })) };
    expect(detect([merged], diff)[0]?.reasons).toContainEqual({
      kind: "literal", anchor: literals[0], path: "src/billing/policy.ts",
      line: "export const refundWindowDays = 30;",
    });
  });

  it("counts only detector matches unrelated to the same-line evidence", async () => {
    const reader = repo({
      "src/billing/policy.ts": "export const refundWindowDays = 30;",
      "src/billing/ui.ts": "const refundTableWidth = 30;\nconst windowWidth = 30;\nconst refundFraction = 30.5;",
      "src/metrics.ts": "const windowWidth = 30;\n".repeat(100),
    });
    const result = await suggestAnchors(refund, reader, { maxUnrelatedLiteralMatches: 1 });
    expect(result.literals.map(parseLiteralAnchor)).toEqual([
      { text: "30", near: ["refund", "window"], in: "src/billing/**" },
    ]);
    expect(result.warnings).toEqual([expect.stringContaining("2 unrelated lines")]);
    expect((await suggestAnchors(refund, reader, { maxUnrelatedLiteralMatches: 2 })).warnings).toEqual([]);
    expect((await suggestAnchors(refund, repo({ "src/metrics.ts": "const width = 30;\n".repeat(100) }))).literals)
      .toEqual([]);
  });

  it("uses promise and scope words for initial file evidence when there is no value", async () => {
    const { value: _value, ...promise } = refund;
    const result = await suggestAnchors({ ...promise, promise: "Customers have a refund window." }, repo({
      "src/policy.ts": "export const annualRefund = true;",
      "src/noise.ts": "export const refund = 30;",
    }));
    expect(result.files).toEqual(["src/policy.ts"]);
    expect(result.literals).toEqual([]);
    expect(result.evidence[0]).toMatchObject({ path: "src/policy.ts", line: 1 });
  });

  it("uses file count to break specificity ties and retains detector-valid escaped paths", async () => {
    const files = {
      "src/a.ts": "const refund_window_days = 30;",
      "src/[b].ts": "const refundWindowDays = 30;",
      "src/c.ts": "const refundWindowDays = 30;",
      "src/refunds/d.ts": "return REFUND_WINDOW_DAYS;",
      "src/refunds/e.ts": "return REFUND_WINDOW_DAYS;",
      "src/refunds/f.ts": "return REFUND_WINDOW_DAYS;",
    };
    const result = await suggestAnchors(refund, repo(files));
    expect(result.symbols).toEqual(["refundWindowDays", "refund_window_days", "REFUND_WINDOW_DAYS"]);
    const record = validatePromiseRecord({ ...refund, anchors: { files: result.files } });
    expect(detect([record], { files: [{ path: "src/[b].ts", added: [], removed: [] }] })[0]?.reasons)
      .toEqual([{ kind: "file", anchor: "src/\\[b\\].ts", path: "src/[b].ts" }]);
  });

  it("quotes multiword literals and caps new anchors without dropping existing ones", async () => {
    const result = await suggestAnchors({
      ...refund,
      value: { refund_status: "grace period" },
      anchors: { files: ["legacy.ts", "older.ts"] },
    }, repo({
      "src/refund policy.ts": 'export const refundStatus = "grace period";',
      "testable.ts": 'export const refundStatus = "grace period";',
    }), { maxSuggestions: 1 });
    expect(result.files).toEqual(["legacy.ts", "older.ts", "src/refund policy.ts"]);
    expect(result.literals).toHaveLength(1);
    expect(parseLiteralAnchor(result.literals[0]!)).toMatchObject({ text: "grace period" });
  });
});
