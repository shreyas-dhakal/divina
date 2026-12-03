import { describe, expect, it } from "vitest";
import { parseLiteralAnchor, parsePromisesMarkdown, splitList, validatePromiseRecord } from "../src/index.js";

const FULL = `# Our promises

Intro prose is ignored.

## refund-window-annual
Some prose about this promise.
- promise: Annual plans can be refunded pro rata within 30 days
- value: refund_window_days = 30, prorated = true
- scope: plan = annual
- source: Terms of Service §4.2; Acme contract, clause 7.1
- severity: block
- enforce: true
- owner: legal
- anchors:
  - files: src/billing/**, src/refunds/**
  - symbols: refundWindowDays, REFUND_DAYS
  - keys: refund_window_days
  - literals: 30 near refund|window in src/billing/**, \`grace period\`
  - ignore: **/*.test.ts
  - confirmed: true

<!-- ## commented-out
- promise: nope -->

## log-retention
- promise: Logs are kept 90 days
- source: DPA §3
- severity: review
`;

describe("parsePromisesMarkdown", () => {
  it("parses a full promise and a minimal one", () => {
    const { promises, errors } = parsePromisesMarkdown(FULL);
    expect(errors).toEqual([]);
    expect(promises).toHaveLength(2);
    expect(promises[0]).toEqual({
      id: "refund-window-annual",
      promise: "Annual plans can be refunded pro rata within 30 days",
      value: { refund_window_days: 30, prorated: true },
      scope: { plan: "annual" },
      source: "Terms of Service §4.2; Acme contract, clause 7.1",
      severity: "block",
      enforce: true,
      owner: "legal",
      anchors: {
        files: ["src/billing/**", "src/refunds/**"],
        symbols: ["refundWindowDays", "REFUND_DAYS"],
        keys: ["refund_window_days"],
        literals: ["30 near refund|window in src/billing/**", "`grace period`"],
        ignore: ["**/*.test.ts"],
        confirmed: true,
      },
    });
    expect(promises[1]).toEqual({ id: "log-retention", promise: "Logs are kept 90 days", source: "DPA §3", severity: "review" });
  });

  it("ignores HTML comments but keeps line numbers", () => {
    const { errors } = parsePromisesMarkdown("<!--\n\n-->\n## Bad Id\n");
    expect(errors[0]).toMatchObject({ line: 4 });
  });

  it("reports missing required fields with the section line", () => {
    const { promises, errors } = parsePromisesMarkdown("\n## a\n- promise: x\n");
    expect(promises).toEqual([]);
    expect(errors.map((e) => e.message)).toEqual([
      'promise "a" is missing required field "source"',
      'promise "a" is missing required field "severity"',
    ]);
    expect(errors[0]!.line).toBe(2);
  });

  it("suggests the closest field for typos", () => {
    const { errors } = parsePromisesMarkdown("## a\n- promise: x\n- source: y\n- severty: block\n");
    expect(errors[0]!.message).toContain('unknown field "severty"');
    expect(errors[0]!.message).toContain('Did you mean "severity"?');
    expect(errors[0]!.line).toBe(4);
  });

  it("rejects bad ids, duplicate ids and duplicate fields", () => {
    const md = "## Bad Id\n## a\n- promise: x\n- promise: y\n## a\n";
    const msgs = parsePromisesMarkdown(md).errors.map((e) => e.message);
    expect(msgs.some((m) => m.includes('invalid promise id "Bad Id"'))).toBe(true);
    expect(msgs.some((m) => m.includes('duplicate field "promise"'))).toBe(true);
    expect(msgs.some((m) => m.includes('duplicate promise id "a"'))).toBe(true);
  });

  it("validates severity, enforce and anchors fields", () => {
    const base = "## a\n- promise: x\n- source: y\n";
    expect(parsePromisesMarkdown(base + "- severity: urgent\n").errors[0]!.message).toContain("block, review or info");
    expect(parsePromisesMarkdown(base + "- severity: review\n- enforce: true\n").errors[0]!.message).toContain("only applies to severity: block");
    expect(parsePromisesMarkdown(base + "- severity: info\n- enforce: maybe\n").errors[0]!.message).toContain("true or false");
    expect(parsePromisesMarkdown(base + "- severity: info\n- anchors: files=x\n").errors[0]!.message).toContain("nested bullets");
    expect(parsePromisesMarkdown(base + "- severity: info\n- anchors:\n  - file: x\n").errors[0]!.message).toContain('Did you mean "files"?');
    expect(parsePromisesMarkdown(base + "- severity: info\n- anchors:\n  - literals: 30 near\n").errors[0]!.message).toContain('"near"');
    expect(parsePromisesMarkdown(base + "- severity: info\n  - files: x\n").errors[0]!.message).toContain("only allowed under");
  });

  it("rejects malformed value and scope entries", () => {
    const base = "## a\n- promise: x\n- source: y\n- severity: info\n";
    expect(parsePromisesMarkdown(base + "- value: nonsense\n").errors[0]!.message).toContain("key = value");
    expect(parsePromisesMarkdown(base + "- scope: 1bad = x\n").errors[0]!.message).toContain("key = value");
  });

  it("handles CRLF files", () => {
    const { promises, errors } = parsePromisesMarkdown("## a\r\n- promise: x\r\n- source: y\r\n- severity: info\r\n");
    expect(errors).toEqual([]);
    expect(promises[0]!.promise).toBe("x");
  });

  it("returns nothing for a file with no promises", () => {
    expect(parsePromisesMarkdown("# Just a title\n\ntext")).toEqual({ promises: [], errors: [] });
  });
});

describe("splitList", () => {
  it("splits on commas but not inside backticks", () => {
    expect(splitList("a, b ,`c, d`, ,e")).toEqual(["a", "b", "`c, d`", "e"]);
  });
});

describe("parseLiteralAnchor", () => {
  it("parses plain, near and in forms", () => {
    expect(parseLiteralAnchor("30")).toEqual({ text: "30", near: [] });
    expect(parseLiteralAnchor("30 near Refund|Window")).toEqual({ text: "30", near: ["refund", "window"] });
    expect(parseLiteralAnchor("30 in src/**")).toEqual({ text: "30", near: [], in: "src/**" });
    expect(parseLiteralAnchor("30 in src/** near refund")).toEqual({ text: "30", near: ["refund"], in: "src/**" });
  });
  it("supports backticks for spaces, commas and keywords", () => {
    expect(parseLiteralAnchor("`grace period`")).toEqual({ text: "grace period", near: [] });
    expect(parseLiteralAnchor("`near` near x")).toEqual({ text: "near", near: ["x"] });
    expect(parseLiteralAnchor("30 in `src/{a,b}/**`")).toEqual({ text: "30", near: [], in: "src/{a,b}/**" });
  });
  it("rejects malformed anchors", () => {
    for (const bad of ["", "30 near", "30 in", "30 near a near b", "30 in a in b", "30 foo", "`oops", "30 near |"]) {
      expect(() => parseLiteralAnchor(bad), bad).toThrow();
    }
  });
});

describe("examples/PROMISES.md", () => {
  it("parses without errors", async () => {
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(new URL("../../../examples/PROMISES.md", import.meta.url), "utf8");
    const { promises, errors } = parsePromisesMarkdown(text);
    expect(errors).toEqual([]);
    expect(promises.map((p) => p.id)).toEqual(["refund-window-annual", "uptime-sla", "log-retention", "export-no-ads", "onboarding-call-acme"]);
  });
});

describe("anchors.comments", () => {
  const doc = (v: string) => `## p\n- promise: x\n- source: s\n- severity: review\n- anchors:\n  - keys: k\n  - comments: ${v}\n`;
  it("parses `comments: include`", () => {
    const { promises, errors } = parsePromisesMarkdown(doc("include"));
    expect(errors).toEqual([]);
    expect(promises[0]!.anchors).toMatchObject({ keys: ["k"], comments: "include" });
  });
  it("rejects other values", () => {
    const { promises, errors } = parsePromisesMarkdown(doc("exclude"));
    expect(promises).toEqual([]);
    expect(errors[0]!.message).toMatch(/"comments" must be include/);
  });
  it("validatePromiseRecord checks it", () => {
    const rec = { id: "p", promise: "x", source: "s", severity: "review" };
    expect(validatePromiseRecord({ ...rec, anchors: { comments: "include" } }).anchors?.comments).toBe("include");
    expect(() => validatePromiseRecord({ ...rec, anchors: { comments: "exclude" } })).toThrow(/anchors.comments/);
    expect(() => validatePromiseRecord({ ...rec, anchors: { comments: true } })).toThrow(/anchors.comments/);
  });
});

describe("anchors.headings", () => {
  const doc = (v: string) => `## p\n- promise: x\n- source: s\n- severity: review\n- anchors:\n  - symbols: f\n  - headings: ${v}\n`;
  it("parses `headings: include` and rejects other values", () => {
    expect(parsePromisesMarkdown(doc("include")).promises[0]!.anchors).toMatchObject({ symbols: ["f"], headings: "include" });
    const bad = parsePromisesMarkdown(doc("yes"));
    expect(bad.promises).toEqual([]);
    expect(bad.errors[0]!.message).toMatch(/"headings" must be include/);
  });
  it("validatePromiseRecord checks it", () => {
    const rec = { id: "p", promise: "x", source: "s", severity: "review" };
    expect(validatePromiseRecord({ ...rec, anchors: { headings: "include" } }).anchors?.headings).toBe("include");
    expect(() => validatePromiseRecord({ ...rec, anchors: { headings: "exclude" } })).toThrow(/anchors.headings/);
  });
});
