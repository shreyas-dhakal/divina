import type { SourceDocument, SourceKind } from "../types.js";

const MAX_EXPORT_BYTES = 1024 * 1024;
export const MAX_ROWS = 1000;
/** Unicode-aware so internationalised addresses (e.g. josé@example.com, user@exämple.com) are masked too. */
const EMAIL = /(?<![\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-])[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu;

export type ConnectorIssue =
  | { row: number; code: "wrong-column-count" | "invalid-record" | "invalid-id" | "invalid-plan" | "invalid-commitment" }
  | { row: number; code: "duplicate-id"; firstRow: number };

export interface ConnectorBatch {
  documents: SourceDocument[];
  /** One issue per skipped record, with its CSV start line or one-based JSON array position. */
  issues: ConnectorIssue[];
}

export function checkExport(input: string, sourceId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(sourceId)) {
    throw new Error("Source ID must be a short opaque identifier (1 to 64 ASCII letters, digits, underscores or hyphens)");
  }
  if (Buffer.byteLength(input) > MAX_EXPORT_BYTES) throw new Error(`Export exceeds ${MAX_EXPORT_BYTES} bytes`);
}

export function validText(value: unknown, maxBytes: number, minLength = 1): value is string {
  return typeof value === "string" && value.trim().length >= minLength && Buffer.byteLength(value) <= maxBytes
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(value);
}

export function makeDocument(sourceId: string, ref: string, locator: string, kind: SourceKind, text: string): SourceDocument {
  const redacted = text.replace(EMAIL, "[redacted email]");
  return {
    id: `${sourceId}:${ref}`,
    title: `${sourceId} — ${locator}`,
    kind,
    sensitivity: "restricted",
    text: `# ${locator}\n\n${redacted}`,
  };
}

export function duplicateIssue(seen: Map<string, number>, id: string, row: number): ConnectorIssue | undefined {
  const firstRow = seen.get(id);
  if (firstRow !== undefined) return { row, code: "duplicate-id", firstRow };
  seen.set(id, row);
  return undefined;
}
