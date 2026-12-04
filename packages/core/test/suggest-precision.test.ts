import { type PromiseRecord } from "@getdivina/spec";
import { describe, expect, it } from "vitest";
import { suggestAnchors, type RepoReader } from "../src/index.js";

const refund: PromiseRecord = {
  id: "annual-refund",
  promise: "Annual refunds are available within the refund window.",
  value: { refund_window_days: 30 },
  scope: { plan: "annual" },
  severity: "review",
  source: "Terms §4.2",
};
const repo = (files: Record<string, string>): RepoReader => ({ listFiles: () => Object.keys(files), readFile: (p) => files[p] });

describe("suggestAnchors: literal collisions", () => {
  const files = {
    "src/billing/policy.ts": "export const refundWindowDays = 30;",
    "src/billing/illustration.ts": "const refundIconWidth = 30;",
  };
  it("withholds a literal that also matches an unrelated line, and says why", () => {
    const s = suggestAnchors(refund, repo(files));
    expect(s.literals).toEqual([]);
    expect(s.evidence.some((e) => e.anchor.startsWith("30 near"))).toBe(false);
    expect(s.warnings).toEqual([expect.stringMatching(/Literal ".*" was not suggested: it also matches 1 unrelated line \(e\.g\. src\/billing\/illustration\.ts: const refundIconWidth = 30;\)/)]);
    // The exact anchor is still offered.
    expect(s.symbols).toContain("refundWindowDays");
  });
  it("still suggests a literal when nothing unrelated matches", () => {
    const s = suggestAnchors(refund, repo({ "src/billing/policy.ts": files["src/billing/policy.ts"] }));
    expect(s.literals).toEqual(["30 near refund|window in src/billing/**"]);
    expect(s.warnings).toEqual([]);
  });
  it("ignores unrelated matches in paths the suggestion itself ignores", () => {
    const s = suggestAnchors(refund, repo({ ...files, "src/billing/illustration.ts": "", "src/billing/fixtures/x.ts": "const refundIconWidth = 30;" }));
    expect(s.literals).toEqual(["30 near refund|window in src/billing/**"]);
  });
  it("never removes a literal the author already has", () => {
    const own = "30 near refund in src/billing/**";
    const s = suggestAnchors({ ...refund, anchors: { literals: [own] } }, repo(files));
    expect(s.literals).toEqual([own]);
  });
  it("an explicit maxUnrelatedLiteralMatches keeps the literal and only warns past the limit", () => {
    expect(suggestAnchors(refund, repo(files), { maxUnrelatedLiteralMatches: 1 }).literals).toHaveLength(1);
    expect(suggestAnchors(refund, repo(files), { maxUnrelatedLiteralMatches: 0 }).warnings).toEqual([expect.stringContaining("matches 1 unrelated lines")]);
  });
});

describe("suggestAnchors: whole-file anchors", () => {
  it("withholds a file anchor when the file has an unrelated setting or an editor modeline", () => {
    const s = suggestAnchors(refund, repo({
      "src/billing/settings.yml": "refund_window_days: 30\n# vim: set ts=2:\n",
      "src/billing/shared.yml": "refund_window_days: 30\nother_setting: 1\n",
    }));
    expect(s.files).toEqual([]);
    expect(s.keys).toEqual(["refund_window_days"]);
    expect(s.warnings.join("\n")).toMatch(/Whole-file anchor "src\/billing\/settings.yml" was not suggested.*# vim: set ts=2:/);
    expect(s.warnings.join("\n")).toMatch(/Whole-file anchor "src\/billing\/shared.yml" was not suggested.*other_setting: 1/);
  });
  it("suggests a file anchor for a file that is wholly about the promise", () => {
    const s = suggestAnchors(refund, repo({ "src/billing/refund-window.yml": "refund_window_days: 30\n\n" }));
    expect(s.files).toEqual(["src/billing/refund-window.yml"]);
    expect(s.warnings).toEqual([]);
  });
  it("keeps whole-file anchors the author already wrote", () => {
    const s = suggestAnchors({ ...refund, anchors: { files: ["src/billing/settings.yml"] } },
      repo({ "src/billing/settings.yml": "refund_window_days: 30\n# vim: set ts=2:\n" }));
    expect(s.files).toEqual(["src/billing/settings.yml"]);
    expect(s.warnings).toEqual([]);
  });
});
