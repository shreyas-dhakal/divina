import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { detect, LocalStore, parseUnifiedDiff } from "@getdivina/core";
import type { DiffFile, MatchReason, PromiseRecord } from "@getdivina/core";
import { outcome } from "./metrics.js";
import type { Outcome } from "./metrics.js";

interface ExpectedEvidence {
  path: string;
  line: string;
}

interface Fixture {
  diff: string;
  note: string;
  expected: Record<string, ExpectedEvidence>;
  "known-gap"?: Record<string, string>;
}

export interface Decision {
  repo: string;
  diff: string;
  note: string;
  promiseId: string;
  outcome: Outcome;
  expected?: ExpectedEvidence;
  configuredAnchors?: PromiseRecord["anchors"];
  reasons: MatchReason[];
  fileChanges?: DiffFile[];
  knownGap?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFixture(value: unknown): value is Fixture {
  return record(value)
    && typeof value.diff === "string" && /^[a-z0-9-]+\.diff$/.test(value.diff)
    && typeof value.note === "string" && value.note.length > 0
    && record(value.expected)
    && Object.values(value.expected).every((item) => record(item)
      && typeof item.path === "string" && item.path.length > 0
      && typeof item.line === "string" && item.line.length > 0)
    && (value["known-gap"] === undefined || (record(value["known-gap"])
      && Object.values(value["known-gap"]).every((id) => typeof id === "string" && /^[a-z0-9-]+$/.test(id))));
}

export interface EvaluateOptions {
  /** Run every promise with `anchors.headings: "include"`, to measure the opt-in. Not what the corpus declares. */
  forceHeadings?: boolean;
}

export async function evaluateCorpus(root: string, options: EvaluateOptions = {}): Promise<{ repoCount: number; fixtureCount: number; decisions: Decision[] }> {
  const repos = (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const decisions: Decision[] = [];
  let fixtureCount = 0;

  for (const repo of repos) {
    const dir = join(root, repo);
    const declared = await new LocalStore(join(dir, "PROMISES.md")).list();
    const promises = options.forceHeadings
      ? declared.map((promise) => ({ ...promise, anchors: { ...promise.anchors, headings: "include" as const } }))
      : declared;
    const promiseIds = new Set(promises.map((promise) => promise.id));
    const fixtures: unknown = JSON.parse(await readFile(join(dir, "labels.json"), "utf8"));
    if (!Array.isArray(fixtures) || !fixtures.every(isFixture) || fixtures.length < 6 || promises.length === 0) {
      throw new Error(`${repo}: expected valid labels for at least six diffs and at least one promise`);
    }
    const files = new Set((await readdir(dir)).filter((name) => name.endsWith(".diff")));

    for (const fixture of fixtures) {
      const label = `${repo}/${fixture.diff}`;
      if (!files.delete(fixture.diff)) throw new Error(`${label}: missing or duplicate diff`);
      const knownGaps = fixture["known-gap"] ?? {};
      for (const id of [...Object.keys(fixture.expected), ...Object.keys(knownGaps)]) {
        if (!promiseIds.has(id)) throw new Error(`${label}: unknown promise ${id}`);
      }

      const patch = await readFile(join(dir, fixture.diff), "utf8");
      const diff = parseUnifiedDiff(patch);
      const matches = new Map(detect(promises, diff).map((match) => [match.promiseId, match.reasons]));
      for (const { id, anchors } of promises) {
        const expected = Object.hasOwn(fixture.expected, id) ? fixture.expected[id] : undefined;
        const reasons = matches.get(id);
        const fileReasons = expected || !reasons ? [] : reasons.filter((reason) => reason.kind === "file");
        decisions.push({
          repo,
          diff: fixture.diff,
          note: fixture.note,
          promiseId: id,
          outcome: outcome(expected !== undefined, reasons !== undefined),
          expected,
          configuredAnchors: expected && !reasons ? anchors : undefined,
          reasons: reasons ?? [],
          fileChanges: fileReasons.length > 0
            ? diff.files.filter((file) => fileReasons.some((reason) => reason.path === file.path))
            : undefined,
          knownGap: Object.hasOwn(knownGaps, id) ? knownGaps[id] : undefined,
        });
      }
    }

    if (files.size > 0) throw new Error(`${repo}: unlabeled diffs: ${[...files].sort().join(", ")}`);
    fixtureCount += fixtures.length;
  }
  if (repos.length < 8 || fixtureCount < 100) throw new Error("Corpus requires at least eight repos and 100 diffs");
  return { repoCount: repos.length, fixtureCount, decisions };
}
