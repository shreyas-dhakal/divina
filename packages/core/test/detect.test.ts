import { describe, expect, it } from "vitest";
import { detect, promisesForFiles, type Diff, type PromiseRecord } from "../src/index.js";

const p = (id: string, anchors?: PromiseRecord["anchors"]): PromiseRecord => ({
  id, promise: id, source: "test", severity: "review", anchors,
});
const d = (path: string, added: string[] = [], removed: string[] = []): Diff => ({ files: [{ path, added, removed }] });

describe("detect: anchor kinds", () => {
  it("matches file globs", () => {
    const m = detect([p("a", { files: ["src/billing/**"] })], d("src/billing/refund.ts"));
    expect(m).toEqual([{ promiseId: "a", reasons: [{ kind: "file", anchor: "src/billing/**", path: "src/billing/refund.ts" }] }]);
  });
  it("glob does not match other dirs; dotfiles and ./ prefix handled", () => {
    expect(detect([p("a", { files: ["src/billing/**"] })], d("src/other/x.ts"))).toEqual([]);
    expect(detect([p("a", { files: ["**/*.yml"] })], d(".github/ci.yml"))).toHaveLength(1);
    expect(detect([p("a", { files: ["src/*.ts"] })], d("./src/x.ts"))).toHaveLength(1);
  });
  it("matches symbols with line", () => {
    const m = detect([p("a", { symbols: ["refundWindow"] })], d("x.ts", ["const refundWindow = 1;"]));
    expect(m[0]!.reasons).toEqual([{ kind: "symbol", anchor: "refundWindow", path: "x.ts", line: "const refundWindow = 1;" }]);
  });
  it("matches keys", () => {
    const m = detect([p("a", { keys: ["REFUND_WINDOW_DAYS"] })], d("c.env", ["REFUND_WINDOW_DAYS=14"]));
    expect(m[0]!.reasons[0]).toMatchObject({ kind: "key", anchor: "REFUND_WINDOW_DAYS" });
  });
  it("matches literals", () => {
    const m = detect([p("a", { literals: ["30"] })], d("x.ts", ["days: 30,"]));
    expect(m[0]!.reasons[0]).toMatchObject({ kind: "literal", anchor: "30", line: "days: 30," });
  });
  it("collects all reasons of mixed kinds", () => {
    const m = detect(
      [p("a", { files: ["src/**"], symbols: ["fn"], literals: ["30"] })],
      d("src/x.ts", ["fn(30)"]),
    );
    expect(m[0]!.reasons.map((r) => r.kind).sort()).toEqual(["file", "literal", "symbol"]);
  });
  it("reports one reason per matching line and per file", () => {
    const diff: Diff = { files: [
      { path: "a.ts", added: ["x = 30", "y = 30"], removed: [] },
      { path: "b.ts", added: [], removed: ["z = 30"] },
    ] };
    const m = detect([p("a", { literals: ["30"] })], diff);
    expect(m[0]!.reasons.map((r) => r.path)).toEqual(["a.ts", "a.ts", "b.ts"]);
  });
});

describe("detect: promises", () => {
  it("returns one Match per touched promise, preserving order", () => {
    const ps = [p("a", { literals: ["30"] }), p("b", { symbols: ["nope"] }), p("c", { files: ["x.ts"] })];
    expect(detect(ps, d("x.ts", ["30"])).map((m) => m.promiseId)).toEqual(["a", "c"]);
  });
  it("never matches promises with no anchors or empty anchors", () => {
    const ps = [p("none"), p("empty", {}), p("lists", { files: [], symbols: [], keys: [], literals: [] }), p("blank", { literals: [""] })];
    expect(detect(ps, d("x.ts", ["anything 30"], ["more"]))).toEqual([]);
  });
  it("empty diff / empty promises", () => {
    expect(detect([p("a", { literals: ["30"] })], { files: [] })).toEqual([]);
    expect(detect([], d("x.ts", ["30"]))).toEqual([]);
  });
});

describe("detect: removed lines", () => {
  it("a deleted 30 still counts", () => {
    const m = detect([p("a", { literals: ["30"] })], d("x.ts", ["days: 14,"], ["days: 30,"]));
    expect(m).toHaveLength(1);
    expect(m[0]!.reasons[0]!.line).toBe("days: 30,");
  });
  it("removed symbol counts", () => {
    expect(detect([p("a", { symbols: ["refundWindow"] })], d("x.ts", [], ["refundWindow()"]))).toHaveLength(1);
  });
});

describe("detect: false-positive guards", () => {
  const lit = (anchor: string, line: string) => detect([p("a", { literals: [anchor] })], d("x.ts", [line]));
  it("130 / 300 / 30d / x30 / 30_000 do not match literal 30", () => {
    for (const line of ["n = 130", "n = 300", "ttl = 30d", "x30 = 1", "a = 30_000", "v1.30", "30.5", "1.30"])
      expect(lit("30", line), line).toEqual([]);
  });
  it("matches 30 at word edges and punctuation", () => {
    for (const line of ["30", "(30)", "days=30;", '"30"', "a 30 b", "30."])
      expect(lit("30", line), line).toHaveLength(1);
  });
  it("matches a later occurrence after a glued one", () => {
    expect(lit("30", "130 and 30")).toHaveLength(1);
  });
  it("symbols respect word boundaries", () => {
    const s = (line: string) => detect([p("a", { symbols: ["refund"] })], d("x.ts", [line]));
    expect(s("refundAll()")).toEqual([]);
    expect(s("prerefund")).toEqual([]);
    expect(s("a_refund")).toEqual([]);
    expect(s("refund()")).toHaveLength(1);
    expect(s("this.refund")).toHaveLength(1);
  });
  it("is case sensitive", () => {
    expect(detect([p("a", { symbols: ["Refund"] })], d("x.ts", ["refund"]))).toEqual([]);
  });
  it("anchors starting/ending with non-word chars", () => {
    expect(lit("$30", "price = $30")).toHaveLength(1);
    expect(detect([p("a", { keys: ["feature-x"] })], d("x.ts", ["flags['feature-x']"]))).toHaveLength(1);
    expect(detect([p("a", { keys: ["feature-x"] })], d("x.ts", ["feature-xy"]))).toEqual([]);
  });
  it("file glob does not match by substring", () => {
    expect(detect([p("a", { files: ["src/billing/**"] })], d("lib/src/billing/x.ts"))).toEqual([]);
  });
  it("anchors are matched literally, not as regex", () => {
    expect(lit("a.c", "abc")).toEqual([]);
    expect(lit("a.c", "a.c")).toHaveLength(1);
  });
});

describe("promisesForFiles", () => {
  const ps = [
    p("billing", { files: ["src/billing/**"], literals: ["30"] }),
    p("lit-only", { literals: ["30"] }),
    p("none"),
  ];
  it("matches only files anchors", () => {
    expect(promisesForFiles(ps, ["src/billing/a.ts", "README.md"])).toEqual([
      { promiseId: "billing", reasons: [{ kind: "file", anchor: "src/billing/**", path: "src/billing/a.ts" }] },
    ]);
  });
  it("returns nothing for unrelated or empty paths", () => {
    expect(promisesForFiles(ps, ["x.ts"])).toEqual([]);
    expect(promisesForFiles(ps, [])).toEqual([]);
  });
});
