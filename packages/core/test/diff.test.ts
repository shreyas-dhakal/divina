import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/index.js";

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");

describe("parseUnifiedDiff", () => {
  it("parses a simple modification", () => {
    const patch = "diff --git a/a.ts b/a.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n";
    expect(parseUnifiedDiff(patch)).toEqual({ files: [{ path: "a.ts", added: ["new"], removed: ["old"] }] });
  });
  it("empty input", () => {
    expect(parseUnifiedDiff("")).toEqual({ files: [] });
    expect(parseUnifiedDiff("\n\n")).toEqual({ files: [] });
  });
  describe("fixture with renames, new/deleted, binary, mode, tricky lines", () => {
    const { files } = parseUnifiedDiff(fx("rename-and-more.diff"));
    const by = (p: string) => files.find((f) => f.path === p)!;
    it("lists all files", () => {
      expect(files.map((f) => f.path)).toEqual(["src/new.ts", "docs/new.md", "old.txt", "img.png", "run.sh", "tricky.sql"]);
    });
    it("rename reports new path (with spaces in old) and multiple hunks", () => {
      expect(by("src/new.ts")).toEqual({
        path: "src/new.ts", added: ["const refundWindow = 14;", "added later"], removed: ["const refundWindow = 30;"],
      });
    });
    it("new file", () => expect(by("docs/new.md")).toEqual({ path: "docs/new.md", added: ["# Title", "text"], removed: [] }));
    it("deleted file keeps old path", () => expect(by("old.txt")).toEqual({ path: "old.txt", added: [], removed: ["gone one", "gone two"] }));
    it("binary file has no lines", () => expect(by("img.png")).toEqual({ path: "img.png", added: [], removed: [] }));
    it("mode-only change is listed", () => expect(by("run.sh")).toEqual({ path: "run.sh", added: [], removed: [] }));
    it("content lines that look like headers are content", () => {
      expect(by("tricky.sql")).toEqual({ path: "tricky.sql", added: ["++ b comment"], removed: ["-- a comment"] });
    });
  });
  it("pure rename without changes", () => {
    const patch = "diff --git a/x.ts b/y.ts\nsimilarity index 100%\nrename from x.ts\nrename to y.ts\n";
    expect(parseUnifiedDiff(patch).files).toEqual([{ path: "y.ts", added: [], removed: [] }]);
  });
  it("hunk header without counts (single line)", () => {
    const patch = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n";
    expect(parseUnifiedDiff(patch).files[0]).toMatchObject({ added: ["y"], removed: ["x"] });
  });
  it("CRLF line endings", () => {
    const patch = "diff --git a/a b/a\r\n--- a/a\r\n+++ b/a\r\n@@ -1 +1 @@\r\n-x\r\n+y\r\n";
    expect(parseUnifiedDiff(patch).files[0]).toMatchObject({ path: "a", added: ["y"], removed: ["x"] });
  });
  it("quoted paths with unicode escapes", () => {
    const patch = 'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"\n--- "a/caf\\303\\251.ts"\n+++ "b/caf\\303\\251.ts"\n@@ -1 +1 @@\n-a\n+b\n';
    expect(parseUnifiedDiff(patch).files[0]!.path).toBe("café.ts");
  });
  it("plain unified diff without git header", () => {
    const patch = "--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+b\n";
    expect(parseUnifiedDiff(patch).files).toEqual([{ path: "f.txt", added: ["b"], removed: ["a"] }]);
  });
  it("blank context lines inside a hunk (stripped trailing space)", () => {
    const patch = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n";
    expect(parseUnifiedDiff(patch).files[0]).toMatchObject({ added: ["c"], removed: ["b"] });
  });
  it("does not leak lines between files", () => {
    const patch = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-1\n+2\ndiff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-3\n+4\n";
    expect(parseUnifiedDiff(patch).files).toEqual([
      { path: "a", added: ["2"], removed: ["1"] },
      { path: "b", added: ["4"], removed: ["3"] },
    ]);
  });
});
