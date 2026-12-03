import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFsRepoReader, suggestAnchors, type PromiseRecord } from "../src/index.js";
import { readPromisesFile } from "../src/local-store.js";

const time = (fn: () => unknown) => {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
};
const promise: PromiseRecord = { id: "p", promise: "Refunds within 30 days", source: "s", severity: "review", value: { refund_window_days: 30 } };

function withRepo(files: Record<string, string>, run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "divina-perf-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      const full = join(root, path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, text);
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("perf: suggest, repo reader and local store on hostile repository files", () => {
  it(".gitignore lines with long whitespace runs are linear", { retry: 3 }, () => {
    const small = "a" + " ".repeat(100_000) + "x\n";
    const big = "a" + " ".repeat(900_000) + "x\n" + "b" + " ".repeat(100_000) + "\n";
    const run = (gitignore: string) => withRepo({ ".gitignore": gitignore, "a.txt": "x" }, (root) => {
      const reader = createFsRepoReader(root, { maxFileBytes: 2 * 1024 * 1024 });
      reader.listFiles();
    });
    const ta = Math.max(time(() => run(small)), 3);
    const tb = time(() => run(big));
    expect(tb / ta, `${ta} -> ${tb}`).toBeLessThan(30);
    expect(tb).toBeLessThan(1000);
  });

  it("skips .gitignore patterns that would make matching super-linear instead of hanging", () => {
    withRepo({ ".gitignore": "*a*a*a*a*a*a*b\nignored.txt\n", ["a".repeat(200) + ".txt"]: "x", "ignored.txt": "x", "keep.txt": "x" }, (root) => {
      const t0 = performance.now();
      const paths = createFsRepoReader(root).listFiles();
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(paths).toContain("keep.txt");
      expect(paths).not.toContain("ignored.txt"); // the safe rules still apply
    });
  });

  it("suggestAnchors on a 1 MB line and a 200,000-file repo stays fast", () => {
    const huge = { listFiles: () => ["a.ts"], readFile: () => "refund_window_days = 30 ".repeat(45_000) };
    expect(time(() => suggestAnchors(promise, huge))).toBeLessThan(1500);
    const paths = Array.from({ length: 200_000 }, (_, i) => `src/d${i % 100}/f${i}.ts`);
    const many = { listFiles: () => paths, readFile: () => "const refund_window_days = 30;" };
    expect(time(() => suggestAnchors(promise, many, { maxSuggestions: 5 }))).toBeLessThan(20_000);
  });

  it("a hostile glob in an existing promise is reported, not hung on", () => {
    const evil: PromiseRecord = { ...promise, anchors: { ignore: ["*a*a*a*a*b"] } };
    expect(() => suggestAnchors(evil, { listFiles: () => ["a".repeat(300)], readFile: () => "x" })).toThrow(/too many \* wildcards/);
  });

  it("readPromisesFile reports a hostile glob as a validation error with its line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "divina-perf-"));
    try {
      const file = join(dir, "PROMISES.md");
      writeFileSync(file, "## a\n- promise: x\n- source: y\n- severity: info\n- anchors:\n  - files: *a*a*a*a*b\n");
      const r = await readPromisesFile(file);
      expect(r.promises).toEqual([]);
      expect(r.errors[0]).toMatch(/PROMISES\.md:1: .*too many \* wildcards/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
