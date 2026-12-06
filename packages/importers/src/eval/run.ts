import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractCandidates } from "../extract.js";
import type { ModelClient } from "../model.js";
import type { ExtractionResult, SourceDocument, SourceKind, Sensitivity } from "../types.js";

export const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures");

export interface LabelledDocument {
  doc: SourceDocument;
  expected: string[];
}

export function loadLabelled(dir = FIXTURES_DIR): LabelledDocument[] {
  const labels = JSON.parse(readFileSync(path.join(dir, "labels.json"), "utf8")) as {
    documents: { id: string; file: string; kind: SourceKind; sensitivity: Sensitivity; title: string; expected: string[] }[];
  };
  return labels.documents.map((d) => ({
    doc: { id: d.id, kind: d.kind, title: d.title, sensitivity: d.sensitivity, text: readFileSync(path.join(dir, d.file), "utf8") },
    expected: d.expected,
  }));
}

export function loadRecorded(dir = FIXTURES_DIR): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(dir, "recorded", "recorded.json"), "utf8"));
}

export interface DocScore {
  documentId: string;
  expected: number;
  candidates: number;
  truePositives: number;
  recall: number;
  precision: number;
  rejected: number;
  unconverted: number;
  /** Expected clauses no candidate matched. */
  missed: string[];
  /** Clauses the model flagged as commitments it could not structure. */
  unconvertedClauses: { quote: string; reason: string }[];
}

export interface EvalReport {
  extractor: string;
  perDocument: DocScore[];
  overall: { expected: number; candidates: number; truePositives: number; recall: number; precision: number };
}

export const ratio = (a: number, b: number) => (b === 0 ? 1 : a / b);

/** Two spans match when they overlap by at least half of the shorter one. */
function overlaps(a: [number, number], b: [number, number]): boolean {
  const o = Math.min(a[1], b[1]) - Math.max(a[0], b[0]);
  return o > 0 && o / Math.min(a[1] - a[0], b[1] - b[0]) >= 0.5;
}

/**
 * Score one document's extraction against its hand labels.
 * Recall = expected clauses matched by some candidate / expected clauses.
 * Precision = candidates that matched a not-yet-matched expected clause / candidates.
 * A second candidate on the same clause counts against precision. Rejected (hallucinated) candidates never
 * reach the candidate list, so they affect neither number but are reported.
 */
export function scoreDocument(doc: SourceDocument, expected: string[], res: ExtractionResult): DocScore {
  const spans = expected.map((q) => {
    const i = doc.text.indexOf(q);
    if (i < 0) throw new Error(`label for ${doc.id} not in document: ${q.slice(0, 40)}`);
    return [i, i + q.length] as [number, number];
  });
  const matched = new Set<number>();
  let tp = 0;
  for (const c of res.candidates) {
    const k = spans.findIndex((s, i) => !matched.has(i) && overlaps([c.quoteLocation.start, c.quoteLocation.end], s));
    if (k >= 0) {
      matched.add(k);
      tp++;
    }
  }
  return {
    documentId: doc.id,
    expected: expected.length,
    candidates: res.candidates.length,
    truePositives: tp,
    recall: ratio(tp, expected.length),
    precision: ratio(tp, res.candidates.length),
    rejected: res.rejected.length,
    unconverted: res.unconverted.length,
    missed: expected.filter((_, i) => !matched.has(i)),
    unconvertedClauses: res.unconverted.map((u) => ({ quote: u.quote, reason: u.reason })),
  };
}

export function overallOf(scores: DocScore[]): EvalReport["overall"] {
  let E = 0, C = 0, T = 0;
  for (const d of scores) { E += d.expected; C += d.candidates; T += d.truePositives; }
  return { expected: E, candidates: C, truePositives: T, recall: ratio(T, E), precision: ratio(T, C) };
}

export async function runEval(client: ModelClient, docs = loadLabelled()): Promise<EvalReport> {
  const perDocument: DocScore[] = [];
  for (const { doc, expected } of docs) perDocument.push(scoreDocument(doc, expected, await extractCandidates(doc, client)));
  return { extractor: client.id, perDocument, overall: overallOf(perDocument) };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export function formatReport(r: EvalReport, banner: string): string {
  const rows = r.perDocument.map(
    (d) =>
      `${d.documentId.padEnd(10)} expected ${String(d.expected).padStart(2)}  candidates ${String(d.candidates).padStart(2)}  ` +
      `matched ${String(d.truePositives).padStart(2)}  recall ${pct(d.recall).padStart(6)}  precision ${pct(d.precision).padStart(6)}  ` +
      `rejected ${d.rejected}  unconverted ${d.unconverted}`,
  );
  const o = r.overall;
  return [
    banner,
    `extractor: ${r.extractor}`,
    "",
    ...rows,
    "",
    `OVERALL    expected ${o.expected}  candidates ${o.candidates}  matched ${o.truePositives}  recall ${pct(o.recall)}  precision ${pct(o.precision)}`,
    "",
  ].join("\n");
}
