import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { sha256, type Access, type Token } from "./auth.js";
import { invalid, Problem } from "./problem.js";
import type { WithOrg } from "./server.js";
import type { ConnectorAccount } from "./connectors/types.js";

const maxRows = 1000;
const maxColumns = 64;
export const ATTRIBUTE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const termPrefix = "term.";
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const validCell = (cell: string) => Buffer.byteLength(cell) <= 512 && !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(cell);

type AccountRow = { external_ref: string; display_name: string | null; attributes: Record<string, unknown> };

export async function upsertAccounts(client: PoolClient, org: string, rows: AccountRow[], preserveMissingNames = false): Promise<number> {
  const result = await client.query(
    `insert into accounts (org_id, external_ref, display_name, attributes)
     select $1, external_ref, display_name, attributes
     from jsonb_to_recordset($2::jsonb) as a(external_ref text, display_name text, attributes jsonb)
     order by external_ref collate "C"
     on conflict (org_id, external_ref) do update
     set display_name = case when $3 then coalesce(excluded.display_name, accounts.display_name) else excluded.display_name end,
       attributes = excluded.attributes, synced_at = statement_timestamp()
     where (accounts.display_name, accounts.attributes) is distinct from
       (case when $3 then coalesce(excluded.display_name, accounts.display_name) else excluded.display_name end, excluded.attributes)
       or not $3`,
    [org, JSON.stringify(rows), preserveMissingNames]);
  return result.rowCount ?? 0;
}

export function connectorAccountRows(items: ConnectorAccount[]): AccountRow[] {
  if (items.length > maxRows) invalid("Account pages support up to 1000 rows");
  const rows = new Map<string, AccountRow>();
  for (const { externalRef, displayName, attributes } of items) {
    const entries = Object.entries(attributes);
    if (!externalRef || externalRef.trim() !== externalRef || !validCell(externalRef)
      || (displayName !== undefined && !validCell(displayName))
      || entries.length + (displayName === undefined ? 1 : 2) > maxColumns
      || entries.some(([key, value]) => !ATTRIBUTE_NAME.test(key) || ["external_ref", "contract_terms"].includes(key)
        || key.startsWith(termPrefix) || typeof value !== "string" || !validCell(value))) {
      invalid("Connector account violates account import limits");
    }
    const name = displayName ?? rows.get(externalRef)?.display_name ?? null;
    rows.set(externalRef, { external_ref: externalRef, display_name: name, attributes });
  }
  return [...rows.values()];
}

export function requireOrgWide(token: Token): void {
  if (token.project_ids !== null) {
    throw new Problem(403, "project_forbidden", "An organization-wide token is required");
  }
}

// Reserve the key in the business transaction. Postgres serializes concurrent
// retries on the unique key and rolls back the reservation if the write fails.
export async function idempotent<T>(
  client: PoolClient, token: Token, request: FastifyRequest, operation: string, payload: string, write: () => Promise<T>,
): Promise<T> {
  const key = request.headers["idempotency-key"];
  if (key === undefined) return write();
  if (typeof key !== "string" || !/^[!-~]{1,128}$/.test(key)) {
    invalid("Idempotency-Key must have 1 to 128 visible ASCII characters");
  }
  const selector = [token.org_id, token.id, operation, key];
  const hash = sha256(payload);
  const reservation = await client.query(
    `insert into check_idempotency_keys (org_id, token_id, operation, key, request_hash)
     values ($1, $2, $3, $4, $5) on conflict do nothing`, [...selector, hash]);
  if (!reservation.rowCount) {
    const { rows: [stored] } = await client.query<{ request_hash: Buffer; response: T }>(
      `select request_hash, response from check_idempotency_keys
       where org_id = $1 and token_id = $2 and operation = $3 and key = $4`, selector);
    if (!stored?.request_hash.equals(hash)) {
      throw new Problem(409, "idempotency_conflict", "Idempotency-Key was used with a different request");
    }
    return stored.response;
  }
  const response = await write();
  await client.query(
    `update check_idempotency_keys set response = $5::jsonb
     where org_id = $1 and token_id = $2 and operation = $3 and key = $4`, [...selector, JSON.stringify(response)]);
  return response;
}

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let state: "start" | "unquoted" | "quoted" | "closed" = "start";

  function endField() {
    if (row.length === maxColumns) invalid("CSV supports up to 64 columns");
    row.push(field);
    field = "";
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
        field += c;
      }
    } else if (c === "," || c === "\n" || c === "\r") {
      endField();
      state = "start";
      if (c !== ",") {
        if (c === "\r" && text[++i] !== "\n") invalid("CSV line endings must be LF or CRLF");
        rows.push(row);
        row = [];
        if (rows.length > maxRows + 1) invalid("CSV supports up to 1000 data rows");
      }
    } else if (c === '"' && state === "start") {
      state = "quoted";
    } else {
      if (c === '"' || state === "closed") invalid("Malformed CSV quoting");
      field += c;
      state = "unquoted";
    }
  }
  if (state === "quoted") invalid("Unclosed CSV quote");
  if (state !== "start" || row.length) {
    endField();
    rows.push(row);
  }
  if (rows.length > maxRows + 1) invalid("CSV supports up to 1000 data rows");
  return rows;
}

function contractTerm(cell: string): string | number | boolean {
  let value: unknown;
  try {
    value = JSON.parse(cell);
  } catch {
    invalid("Contract term cells must contain a JSON string, number or boolean");
  }
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
    || (typeof value === "string" && !/[\u0000-\u001f\uD800-\uDFFF]/u.test(value))) return value;
  return invalid("Contract term cells must contain a JSON string, number or boolean");
}

function readAccounts(text: string) {
  const [header, ...rows] = csvRows(text.replace(/^\uFEFF/, ""));
  if (!header?.includes("id") || !header.includes("plan") || !rows.length) {
    invalid("CSV requires id and plan columns and at least one data row");
  }
  if (new Set(header).size !== header.length || header.some((key) =>
    !ATTRIBUTE_NAME.test(key) || ["external_ref", "contract_terms"].includes(key)
    || (key.startsWith(termPrefix) && !ATTRIBUTE_NAME.test(key.slice(termPrefix.length))))) {
    invalid("CSV column names must be valid, unique attribute names");
  }
  const ids = new Set<string>();
  return rows.map((row, index) => {
    if (row.length !== header.length || row.some((cell) => !validCell(cell))) {
      invalid(`CSV row ${index + 2} must match the header and have single-line cells of at most 512 bytes`);
    }
    const fields = Object.fromEntries(header.map((key, i) => [key, row[i]!]));
    const { id, display_name, plan, ...custom } = fields;
    if (!id?.trim() || !plan?.trim() || id !== id.trim() || plan !== plan.trim() || ids.has(id)) {
      invalid(`CSV row ${index + 2} requires a unique id and a plan without surrounding whitespace`);
    }
    ids.add(id);
    const attributes: Record<string, unknown> = Object.assign(Object.create(null), { plan });
    const terms: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(custom)) {
      if (value === "") continue;
      if (key.startsWith(termPrefix)) terms[key.slice(termPrefix.length)] = contractTerm(value);
      else attributes[key] = value;
    }
    if (Object.keys(terms).length) attributes.contract_terms = terms;
    return { external_ref: id, display_name: display_name || null, attributes };
  });
}

export function registerAccounts(app: FastifyInstance, withOrg: WithOrg): void {
  void app.register(async (accounts) => {
    accounts.addContentTypeParser("text/csv", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    accounts.post<{ Params: { org: string } }>("/v1/orgs/:org/accounts/import", async (request, reply) => {
      const result = await withOrg(request, [], async (client, token) => {
        requireOrgWide(token);
        if (!Buffer.isBuffer(request.body)) throw new Problem(415, "unsupported_media_type", "Account import requires text/csv");
        let text: string;
        try {
          text = decoder.decode(request.body);
        } catch {
          return invalid("CSV must be valid UTF-8");
        }
        return idempotent(client, token, request, "accounts.import", text, async () => {
          const rows = readAccounts(text);
          await upsertAccounts(client, token.org_id, rows);
          return { imported: rows.length };
        });
      }, undefined, { human: ["admin"] } satisfies Access);
      return reply.header("cache-control", "no-store").send(result);
    });
  });
}
