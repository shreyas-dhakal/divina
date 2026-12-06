import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { LabelledDocument } from "./run.js";
import type { SourceKind, Sensitivity } from "../types.js";

export class UnapprovedFixtureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnapprovedFixtureError";
  }
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function real(p: string, what: string): string {
  if (!existsSync(p)) throw new UnapprovedFixtureError(`${what} does not exist: ${p}`);
  return realpathSync(p);
}

/**
 * Load labelled documents only if the fixtures directory and every document file resolve (symlinks followed)
 * to a place under `approvedDir`. Restricted documents are refused outright: this runner never sends them.
 * `approvedDir` is explicit: there is no default, and nothing outside it can be selected.
 */
export function loadApprovedFixtures(fixturesDir: string, approvedDir: string | undefined): LabelledDocument[] {
  if (!approvedDir) throw new UnapprovedFixtureError("An explicit approved-fixtures directory is required (--approved-dir or DIVINA_EVAL_APPROVED_DIR)");
  const approved = real(path.resolve(approvedDir), "Approved-fixtures directory");
  const fixtures = real(path.resolve(fixturesDir), "Fixtures directory");
  if (!inside(approved, fixtures)) throw new UnapprovedFixtureError(`Fixtures directory ${fixtures} is not under the approved directory ${approved}`);

  const labelsPath = real(path.join(fixtures, "labels.json"), "labels.json");
  if (!inside(approved, labelsPath)) throw new UnapprovedFixtureError("labels.json resolves outside the approved directory");
  const labels = JSON.parse(readFileSync(labelsPath, "utf8")) as {
    documents: { id: string; file: string; kind: SourceKind; sensitivity: Sensitivity; title: string; expected: string[] }[];
  };

  return labels.documents.map((d) => {
    if (d.sensitivity === "restricted") throw new UnapprovedFixtureError(`Document "${d.id}" is restricted; this runner never sends restricted documents`);
    const file = real(path.resolve(fixtures, d.file), `Document file for "${d.id}"`);
    if (!inside(approved, file)) throw new UnapprovedFixtureError(`Document "${d.id}" resolves outside the approved directory`);
    return {
      doc: { id: d.id, kind: d.kind, title: d.title, sensitivity: d.sensitivity, text: readFileSync(file, "utf8") },
      expected: d.expected,
    };
  });
}
