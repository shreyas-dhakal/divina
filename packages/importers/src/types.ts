import type { PromiseRecord, Severity } from "@getdivina/spec";

/** What kind of document this is. Only terms, contract and compliance documents may yield `block`. */
export type SourceKind = "terms" | "contract" | "compliance" | "policy" | "support" | "call" | "other";
export const BLOCK_CAPABLE_KINDS: readonly SourceKind[] = ["terms", "contract", "compliance"];

/** `restricted` documents may only go to a ModelClient with `allowRestricted: true`. */
export type Sensitivity = "public" | "internal" | "restricted";

export interface SourceDocument {
  id: string;
  kind: SourceKind;
  title: string;
  /** Plain text or markdown. */
  text: string;
  url?: string;
  sensitivity: Sensitivity;
}

export interface QuoteLocation {
  /** Character offsets into SourceDocument.text: text.slice(start, end) === quote. */
  start: number;
  end: number;
  /** Clause number / heading the quote sits under, e.g. "§4.2 Refunds". */
  locator?: string;
}

/** A PromiseRecord proposal. Never has anchors or `enforce`; a human confirms it. */
export interface CandidatePromise extends Omit<PromiseRecord, "anchors" | "enforce"> {
  /** Exact source text, verbatim. */
  quote: string;
  quoteLocation: QuoteLocation;
  /** Model's self-reported confidence, clamped to [0, 1]. Not a calibrated probability. */
  confidence: number;
  rationale: string;
  status: "proposed";
  /** Changes the importer made to the model's output (e.g. severity capped). */
  adjustments?: string[];
}

/** A clause that looks like a commitment but was not turned into a structured promise. */
export interface UnconvertedClause {
  quote: string;
  reason: string;
  quoteLocation?: QuoteLocation;
}

export interface RejectedCandidate {
  reason: "quote-not-in-source" | "quote-too-short" | "invalid-shape";
  promise?: string;
  quote?: string;
}

export interface ExtractionResult {
  documentId: string;
  /** Recorded on the import row as `model:<id>`. */
  extractor: string;
  candidates: CandidatePromise[];
  unconverted: UnconvertedClause[];
  /** Model output dropped by the guards, kept so omissions and hallucinations are visible. */
  rejected: RejectedCandidate[];
  chunks: number;
  /** Count of unknown fields the model emitted that were discarded. */
  droppedFields: number;
}

export type { PromiseRecord, Severity };
