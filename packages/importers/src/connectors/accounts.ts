import { csvRecords } from "./csv.js";
import { checkExport, duplicateIssue, makeDocument, validText, type ConnectorBatch } from "./shared.js";

/** Prepare explicitly recorded account commitments for the standard document importer. */
export function readAccountCommitments(input: string, sourceId: string): ConnectorBatch {
  checkExport(input, sourceId);
  const batch: ConnectorBatch = { documents: [], issues: [] };
  const seen = new Map<string, number>();
  for (const { row, fields: [id, plan, commitment] } of csvRecords(input, ["id", "plan", "commitment"], batch.issues)) {
    if (!validText(id, 512) || /[\t\r\n]/.test(id) || id !== id.trim()) {
      batch.issues.push({ row, code: "invalid-id" });
      continue;
    }
    if (!plan || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/.test(plan) || plan !== plan.trim()) {
      batch.issues.push({ row, code: "invalid-plan" });
      continue;
    }
    if (!validText(commitment, 512, 10) || /[\t\r\n]/.test(commitment)) {
      batch.issues.push({ row, code: "invalid-commitment" });
      continue;
    }
    const duplicate = duplicateIssue(seen, id, row);
    if (duplicate) {
      batch.issues.push(duplicate);
      continue;
    }
    batch.documents.push(makeDocument(sourceId, `row:${row}`, `Account CSV row ${row}`, "other", `Plan: ${plan}\n\n${commitment.trim()}`));
  }
  return batch;
}
