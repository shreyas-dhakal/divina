import { csvRecords } from "./csv.js";
import { checkExport, duplicateIssue, makeDocument, MAX_ROWS, validText, type ConnectorBatch, type ConnectorIssue } from "./shared.js";

export interface SupportTicketConfig {
  format: "csv" | "json";
  /** CSV header or dotted JSON object path to an opaque ticket or conversation ID. */
  id: string;
  /** CSV header or dotted JSON object path to the company's customer-facing reply or commitment field. */
  message: string;
  /** JSON only. Top-level property containing the ticket array. Omit for a bare array. */
  recordsKey?: string;
}

interface TicketRecord {
  row: number;
  fields: unknown[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function property(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function* jsonRecords(input: string, config: SupportTicketConfig, issues: ConnectorIssue[]): Iterable<TicketRecord> {
  let body: unknown;
  try {
    body = JSON.parse(input.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Invalid JSON export");
  }
  const records = config.recordsKey === undefined ? body : property(body, config.recordsKey);
  if (!Array.isArray(records)) throw new Error("JSON export must contain a ticket array");
  if (records.length > MAX_ROWS) throw new Error(`JSON supports up to ${MAX_ROWS} ticket rows`);

  const paths = [config.id.split("."), config.message.split(".")];
  for (const [index, record] of records.entries()) {
    const row = index + 1;
    if (!isObject(record)) {
      issues.push({ row, code: "invalid-record" });
    } else {
      yield { row, fields: paths.map((path) => path.reduce<unknown>(property, record)) };
    }
  }
}

/** Prepare offline ticket exports for the standard document importer. */
export function readSupportTickets(input: string, sourceId: string, config: SupportTicketConfig): ConnectorBatch {
  checkExport(input, sourceId);
  const { format, id: idField, message: messageField, recordsKey } = config;
  if (format !== "csv" && format !== "json") throw new Error("Support export format must be csv or json");
  if (!validMapping(idField, format) || !validMapping(messageField, format) || idField === messageField) {
    throw new Error("Map distinct, nonempty ID and message fields");
  }
  if (recordsKey !== undefined && (format !== "json" || !validMapping(recordsKey, "csv"))) {
    throw new Error("recordsKey must name a top-level JSON property");
  }

  const batch: ConnectorBatch = { documents: [], issues: [] };
  const seen = new Map<string, number>();
  const records = format === "csv"
    ? csvRecords(input, [idField, messageField], batch.issues)
    : jsonRecords(input, config, batch.issues);
  for (const { row, fields: [rawId, message] } of records) {
    const id = typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId >= 0 ? String(rawId) : rawId;
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(id)) {
      batch.issues.push({ row, code: "invalid-id" });
      continue;
    }
    if (!validText(message, 16 * 1024, 10)) {
      batch.issues.push({ row, code: "invalid-commitment" });
      continue;
    }
    const duplicate = duplicateIssue(seen, id, row);
    if (duplicate) {
      batch.issues.push(duplicate);
      continue;
    }
    batch.documents.push(makeDocument(sourceId, `ticket:${id}`, `Ticket ${id}`, "support", message.trim().replace(/\r\n?/g, "\n")));
  }
  return batch;
}

function validMapping(value: unknown, format: SupportTicketConfig["format"]): value is string {
  return validText(value, 256) && !/[\t\r\n]/.test(value)
    && (format === "csv" || value.split(".").every((part) => part.trim().length > 0));
}
