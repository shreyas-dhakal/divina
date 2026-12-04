import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detect, LocalStore, parseUnifiedDiff, suggestAnchors } from "@getdivina/core";
import type { PromiseRecord, RepoReader } from "@getdivina/core";

const corpus = join(dirname(fileURLToPath(import.meta.url)), "..", "corpus");
const repos = readdirSync(corpus).filter((name) => statSync(join(corpus, name)).isDirectory()).sort();

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
}

function snapshot(repo: string): RepoReader {
  const root = join(corpus, repo, "snapshot");
  const files = new Map(walk(root).map((path) => [relative(root, path).split("\\").join("/"), path]));
  return { listFiles: () => [...files.keys()], readFile: (path) => files.has(path) ? readFileSync(files.get(path)!, "utf8") : undefined };
}

/** Diffs that hold a known authoring trap, and what each trap is. */
const traps = ["literal-near-collision.diff", "secondary-file-metadata.diff", "comments-only.diff", "format-only.diff"];

describe("suggestAnchors on the corpus snapshots avoids the authoring traps", () => {
  for (const repo of repos) {
    it(repo, async () => {
      const declared = await new LocalStore(join(corpus, repo, "PROMISES.md")).list();
      const reader = snapshot(repo);
      for (const promise of declared) {
        // Suggest from scratch: keep the promise's value/scope, drop the hand-written anchors.
        const { anchors: _anchors, ...bare } = promise;
        const s = suggestAnchors(bare as PromiseRecord, reader);

        // Finding 5: no whole-file anchor on a file with unrelated lines (settings, modeline).
        expect(s.files.filter((f) => f.includes("secondary-policy")), `${repo}/${promise.id} files`).toEqual([]);
        expect(s.files.filter((f) => /policy\.yml$/.test(f)), `${repo}/${promise.id} yml files`).toEqual([]);

        // Applying the suggestion must not raise a false alarm on the trap diffs.
        const anchors = { files: s.files, symbols: s.symbols, keys: s.keys, literals: s.literals, ignore: s.ignore };
        for (const name of traps) {
          const diff = parseUnifiedDiff(readFileSync(join(corpus, repo, name), "utf8"));
          const hits = detect([{ ...bare, anchors } as PromiseRecord], diff).flatMap((m) => m.reasons);
          expect(hits, `${repo}/${promise.id} on ${name}`).toEqual([]);
        }
        // The suggestion is still useful: the exact key is offered for the key-based promises.
        expect(s.keys.length + s.symbols.length, `${repo}/${promise.id} has an exact anchor`).toBeGreaterThan(0);
      }
    });
  }

  it("explains what it withheld", async () => {
    const [promise] = await new LocalStore(join(corpus, "billing-refunds", "PROMISES.md")).list();
    const { anchors: _anchors, ...bare } = promise!;
    const s = suggestAnchors(bare as PromiseRecord, snapshot("billing-refunds"));
    expect(s.warnings.join("\n")).toMatch(/Literal ".*" was not suggested: it also matches \d+ unrelated line/);
    expect(s.warnings.join("\n")).toMatch(/refundIconWidth/);
  });
});
