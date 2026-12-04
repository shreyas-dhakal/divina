import { validatePromiseRecord, type PromiseRecord } from "@getdivina/spec";
import { chunkDocument, locatorAt, type ChunkOptions } from "./chunker.js";
import { extractionSchema, rawCandidateSchema, type ModelClient, type RawCandidate } from "./model.js";
import { buildPrompt } from "./prompt.js";
import {
  BLOCK_CAPABLE_KINDS,
  type CandidatePromise,
  type ExtractionResult,
  type RejectedCandidate,
  type SourceDocument,
  type UnconvertedClause,
} from "./types.js";

export const MIN_QUOTE_CHARS = 10;

export class RestrictedDocumentError extends Error {
  constructor(docId: string, clientId: string) {
    super(`Document "${docId}" is restricted; model client "${clientId}" is not flagged allowRestricted`);
    this.name = "RestrictedDocumentError";
  }
}

export interface ExtractOptions extends ChunkOptions {}

function slugify(s: string, taken: Set<string>): string {
  const base =
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .split("-")
      .slice(0, 6)
      .join("-") || "promise";
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  taken.add(id);
  return id;
}

function typed(v: string): string | number | boolean {
  const t = v.trim();
  if (t === "true") return true;
  if (t === "false") return false;
  if (t !== "" && /^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

function toMap<T>(pairs: { key: string; value: string }[], f: (v: string) => T): Record<string, T> | undefined {
  const out: Record<string, T> = {};
  for (const { key, value } of pairs) if (key.trim() && value.trim()) out[key.trim()] = f(value);
  return Object.keys(out).length ? out : undefined;
}

/** Locate `quote` verbatim, preferring an occurrence inside [from, to). */
export function findQuote(text: string, quote: string, from: number, to: number): number {
  const i = text.indexOf(quote, from);
  if (i >= 0 && i + quote.length <= to) return i;
  return text.indexOf(quote);
}

/**
 * Extract candidate promises. Hard guarantees (enforced here, not by the prompt):
 * quotes must appear verbatim in the source; severity is `block` only for block-capable kinds and measurable
 * values; `enforce` and anchors are never set; unknown model fields are dropped; restricted documents only go to
 * clients flagged allowRestricted.
 */
export async function extractCandidates(
  doc: SourceDocument,
  client: ModelClient,
  opts: ExtractOptions = {},
): Promise<ExtractionResult> {
  if (doc.sensitivity === "restricted" && client.allowRestricted !== true) throw new RestrictedDocumentError(doc.id, client.id);

  const chunks = chunkDocument(doc.text, opts);
  const candidates: CandidatePromise[] = [];
  const unconverted: UnconvertedClause[] = [];
  const rejected: RejectedCandidate[] = [];
  const seenSpans = new Set<number>();
  const seenUnconverted = new Set<number>();
  const ids = new Set<string>();
  let droppedFields = 0;

  for (const chunk of chunks) {
    const raw = await client.complete(buildPrompt(doc, chunk), extractionSchema);

    for (const item of raw.candidates) {
      const parsed = rawCandidateSchema.safeParse(item);
      if (!parsed.success) {
        rejected.push({ reason: "invalid-shape" });
        continue;
      }
      if (item && typeof item === "object") {
        droppedFields += Object.keys(item).filter((k) => !(k in rawCandidateSchema.shape)).length;
      }
      const c = parsed.data;
      const quote = c.quote;
      if (quote.trim().length < MIN_QUOTE_CHARS) {
        rejected.push({ reason: "quote-too-short", promise: c.promise, quote });
        continue;
      }
      const start = findQuote(doc.text, quote, chunk.start, chunk.end);
      if (start < 0) {
        rejected.push({ reason: "quote-not-in-source", promise: c.promise, quote });
        continue;
      }
      if (seenSpans.has(start)) continue;
      seenSpans.add(start);
      candidates.push(buildCandidate(doc, c, start, ids));
    }

    for (const u of raw.unconverted) {
      const start = u.quote.trim().length >= MIN_QUOTE_CHARS ? findQuote(doc.text, u.quote, chunk.start, chunk.end) : -1;
      if (start < 0) {
        rejected.push({ reason: start < 0 && u.quote.trim().length < MIN_QUOTE_CHARS ? "quote-too-short" : "quote-not-in-source", quote: u.quote });
        continue;
      }
      if (seenUnconverted.has(start)) continue;
      seenUnconverted.add(start);
      unconverted.push({
        quote: u.quote,
        reason: u.reason,
        quoteLocation: { start, end: start + u.quote.length, locator: locatorAt(doc.text, start) },
      });
    }
  }

  return { documentId: doc.id, extractor: `model:${client.id}`, candidates, unconverted, rejected, chunks: chunks.length, droppedFields };
}

function buildCandidate(doc: SourceDocument, c: RawCandidate, start: number, ids: Set<string>): CandidatePromise {
  const adjustments: string[] = [];
  const value = toMap(c.value, typed);
  const scope = toMap(c.scope, (v) => v.trim());

  let severity = c.severity;
  if (severity === "block") {
    if (!BLOCK_CAPABLE_KINDS.includes(doc.kind)) {
      severity = "review";
      adjustments.push(`severity block -> review: "${doc.kind}" documents cannot yield block`);
    } else if (!value) {
      severity = "review";
      adjustments.push("severity block -> review: no measurable value was extracted");
    }
  }

  const locator = locatorAt(doc.text, start);
  const confidence = Number.isFinite(c.confidence) ? Math.min(1, Math.max(0, c.confidence)) : 0;
  const cand: CandidatePromise = {
    id: slugify(c.promise, ids),
    promise: c.promise.trim(),
    ...(value ? { value } : {}),
    ...(scope ? { scope } : {}),
    source: locator ? `${doc.title} ${locator}` : doc.title,
    severity,
    ...(c.owner?.trim() ? { owner: c.owner.trim() } : {}),
    quote: c.quote,
    quoteLocation: { start, end: start + c.quote.length, ...(locator ? { locator } : {}) },
    confidence,
    rationale: c.rationale,
    status: "proposed",
    ...(adjustments.length ? { adjustments } : {}),
  };
  return cand;
}

export interface Confirmation {
  /** Reviewer-edited fields. Everything else comes from the candidate. */
  id?: string;
  promise?: string;
  severity?: PromiseRecord["severity"];
  owner?: string;
  /** Only a human reviewer may set this; importers never do. */
  enforce?: boolean;
}

/**
 * Turn a reviewed candidate into a PromiseRecord (no anchors). Validates with validatePromiseRecord.
 * The quote and rationale stay in the import record, not in PROMISES.md.
 */
export function toPromiseRecord(c: CandidatePromise, confirmation: Confirmation = {}): PromiseRecord {
  const rec: Record<string, unknown> = {
    id: confirmation.id ?? c.id,
    promise: confirmation.promise ?? c.promise,
    ...(c.value ? { value: c.value } : {}),
    ...(c.scope ? { scope: c.scope } : {}),
    source: c.source,
    severity: confirmation.severity ?? c.severity,
    ...((confirmation.owner ?? c.owner) ? { owner: confirmation.owner ?? c.owner } : {}),
    ...(confirmation.enforce !== undefined ? { enforce: confirmation.enforce } : {}),
  };
  return validatePromiseRecord(rec, `candidate ${c.id}`);
}
