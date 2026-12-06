import { MAX_ROWS, type ConnectorIssue } from "./shared.js";

const MAX_COLUMNS = 64;

interface CsvRow {
  line: number;
  cells: string[];
}

/** Decode quoted CSV, tracking the physical start line of each record. */
function parseCsv(text: string): CsvRow[] {
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let field = "";
  let line = 1;
  let start = 1;
  let state: "start" | "unquoted" | "quoted" | "closed" = "start";

  function endField() {
    if (cells.length === MAX_COLUMNS) throw new Error(`CSV supports up to ${MAX_COLUMNS} columns (row ${start})`);
    cells.push(field);
    field = "";
  }

  function endRow() {
    endField();
    if (rows.length === MAX_ROWS + 1) throw new Error(`CSV supports up to ${MAX_ROWS} data rows`);
    rows.push({ line: start, cells });
    cells = [];
    start = ++line;
  }

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (state === "quoted") {
      if (c === '"' && text[i + 1] === '"') {
        field += c;
        i++;
      } else if (c === '"') {
        state = "closed";
      } else {
        if (c === "\n") line++;
        field += c;
      }
    } else if (c === "," || c === "\n" || c === "\r") {
      state = "start";
      if (c === ",") {
        endField();
      } else {
        if (c === "\r" && text[++i] !== "\n") throw new Error(`Expected LF or CRLF at CSV row ${start}`);
        endRow();
      }
    } else if (c === '"' && state === "start") {
      state = "quoted";
    } else {
      if (c === '"' || state === "closed") throw new Error(`Malformed CSV quoting at row ${start}`);
      field += c;
      state = "unquoted";
    }
  }

  if (state === "quoted") throw new Error(`Unclosed CSV quote at row ${start}`);
  if (state !== "start" || cells.length) endRow();
  return rows;
}

export function* csvRecords(input: string, required: readonly string[], issues: ConnectorIssue[]) {
  const [header, ...records] = parseCsv(input.replace(/^\uFEFF/, ""));
  if (!header || required.some((key) => !header.cells.includes(key))) {
    throw new Error(`CSV requires these columns: ${required.join(", ")}`);
  }
  if (new Set(header.cells).size !== header.cells.length || header.cells.some((key) => !key.trim() || /[\u0000-\u001f\u007f]/u.test(key))) {
    throw new Error("CSV column names must be nonempty, single-line and unique");
  }
  const columns = required.map((key) => header.cells.indexOf(key));
  for (const { line, cells } of records) {
    if (cells.length !== header.cells.length) {
      issues.push({ row: line, code: "wrong-column-count" });
    } else {
      yield { row: line, fields: columns.map((column) => cells[column]!) };
    }
  }
}
