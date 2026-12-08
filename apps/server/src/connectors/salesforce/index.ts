import {
  ConnectorConfigError,
  ConnectorError,
  type Connector,
  type ConnectorAccount,
} from "../types.js";
import { getJson, throwIfAborted } from "./http.js";

interface SalesforceConfig {
  readonly instanceHost: string;
  readonly object: string;
  readonly attributeMap: Readonly<Record<string, string>>;
  readonly opaque: boolean;
}

const hostPattern = /^(?:https:\/\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.my\.salesforce\.com)$(?![\s\S])/i;
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$(?![\s\S])/;
const attributeKey = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$(?![\s\S])/;
const recordId = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$(?![\s\S])/;
const locatorPath = /^\/services\/data\/v60\.0\/query\/([a-zA-Z0-9]+)-(\d+)$(?![\s\S])/;
const queryPath = "/services/data/v60.0/query";
const maxBatchSize = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateConfig(raw: unknown): SalesforceConfig {
  if (!isRecord(raw) || Object.keys(raw).some(
    (key) => !["instanceHost", "object", "attributeMap", "opaque"].includes(key),
  )) {
    throw new ConnectorConfigError("Salesforce config must contain only supported keys");
  }
  const { instanceHost, object = "Account", attributeMap = {}, opaque = true } = raw;
  const hostname = typeof instanceHost === "string" ? hostPattern.exec(instanceHost)?.[1] : undefined;
  if (!hostname) throw new ConnectorConfigError("Salesforce instanceHost must be a My Domain hostname over HTTPS");
  if (typeof object !== "string" || !identifier.test(object)) {
    throw new ConnectorConfigError("Salesforce object must be an API object identifier");
  }
  if (typeof opaque !== "boolean") throw new ConnectorConfigError("Salesforce opaque must be a boolean");
  if (!isRecord(attributeMap)) throw new ConnectorConfigError("Salesforce attributeMap must be an object");

  const attributes: [string, string][] = [];
  const keys = new Set<string>();
  const fields = new Set<string>();
  for (const [field, key] of Object.entries(attributeMap)) {
    const fieldKey = field.toLowerCase();
    if (!identifier.test(field) || fieldKey === "attributes" || fields.has(fieldKey)) {
      throw new ConnectorConfigError("Salesforce attributeMap must use distinct API field identifiers");
    }
    if (typeof key !== "string" || !attributeKey.test(key) || Object.hasOwn(Object.prototype, key) || keys.has(key)) {
      throw new ConnectorConfigError("Salesforce attributeMap must use distinct, valid account attribute keys");
    }
    keys.add(key);
    fields.add(fieldKey);
    attributes.push([field, key]);
  }
  return { instanceHost: hostname.toLowerCase(), object, attributeMap: Object.fromEntries(attributes), opaque };
}

function selectedFields(config: SalesforceConfig): string {
  const fields = ["Id", "SystemModstamp"];
  if (!config.opaque) fields.push("Name");
  const names = new Set(fields.map((field) => field.toLowerCase()));
  return [...fields, ...Object.keys(config.attributeMap).filter((field) => !names.has(field.toLowerCase()))].join(", ");
}

function timestampLiteral(time: number): string {
  const date = new Date(time);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) {
    throw new ConnectorError("invalid_response", "Salesforce since must be a valid date with a four-digit year");
  }
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

type Locator = { id: string; offset: number };

function parseLocator(path: unknown): Locator | undefined {
  if (typeof path !== "string") return undefined;
  const match = locatorPath.exec(path);
  const offset = Number(match?.[2]);
  if (match?.[1] && Number.isSafeInteger(offset)) return { id: match[1], offset };
  return undefined;
}

interface Resume {
  locator?: Locator;
  path?: string;
  afterId?: string;
  since?: number;
}

function parseCursor(cursor: string): Resume {
  const [path, time, ...rest] = cursor.split("|");
  if (!path || rest.length || (time !== undefined && !/^-?\d+$/.test(time))) {
    throw new ConnectorError("invalid_response", "Salesforce cursor is invalid");
  }
  const since = time === undefined ? undefined : Number(time);
  if (since !== undefined) timestampLiteral(since);
  const locator = parseLocator(path);
  if (locator) return { locator, path, since };

  const afterId = path.startsWith("after:") ? path.slice(6) : "";
  if (recordId.test(afterId)) return { afterId, since };
  throw new ConnectorError("invalid_response", "Salesforce cursor is invalid");
}

function parsePage(data: unknown): { records: unknown[]; nextPath: string | null } {
  if (!isRecord(data) || !Array.isArray(data.records) || typeof data.done !== "boolean") {
    throw new ConnectorError("invalid_response", "Salesforce returned an invalid query page");
  }
  if (data.done) return { records: data.records, nextPath: null };
  const nextPath = data.nextRecordsUrl;
  if (typeof nextPath !== "string" || !parseLocator(nextPath)) {
    throw new ConnectorError("invalid_response", "Salesforce returned an invalid query locator");
  }
  return { records: data.records, nextPath };
}

function mapRecord(record: unknown, config: SalesforceConfig, since?: number): ConnectorAccount | null {
  if (!isRecord(record) || typeof record.Id !== "string" || !recordId.test(record.Id)) {
    throw new ConnectorError("invalid_response", "Salesforce returned an invalid record ID");
  }
  const changedAt = typeof record.SystemModstamp === "string" ? Date.parse(record.SystemModstamp) : NaN;
  if (since !== undefined) {
    if (!Number.isFinite(changedAt)) {
      throw new ConnectorError("invalid_response", "Salesforce returned an invalid modification timestamp");
    }
    if (changedAt < since) return null;
  }
  const item: ConnectorAccount = { externalRef: record.Id, attributes: {} };
  if (Number.isFinite(changedAt)) item.updatedAt = new Date(changedAt).toISOString();
  if (!config.opaque && typeof record.Name === "string" && record.Name) item.displayName = record.Name;

  const values = new Map(Object.entries(record).map(([field, value]) => [field.toLowerCase(), value]));
  for (const [field, key] of Object.entries(config.attributeMap)) {
    const value = values.get(field.toLowerCase());
    if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
      item.attributes[key] = String(value);
    }
  }
  return item;
}

const salesforce: Connector<"accounts", SalesforceConfig> = {
  id: "salesforce",
  kind: "accounts",
  displayName: "Salesforce",
  validateConfig,
  async check(config, ctx) {
    const url = new URL(queryPath, `https://${config.instanceHost}`);
    url.searchParams.set("q", `SELECT ${selectedFields(config)} FROM ${config.object} LIMIT 1`);
    parsePage(await getJson(url, ctx));
  },
  async list(config, ctx, options = {}) {
    throwIfAborted(ctx.signal);
    const resume = options.cursor == null ? undefined : parseCursor(options.cursor);
    const requestedSince = options.since?.getTime();
    if (resume && requestedSince !== undefined && resume.since !== requestedSince) {
      throw new ConnectorError("invalid_response", "Salesforce cursor does not match the requested since date");
    }
    const since = resume?.since ?? requestedSince;
    const literal = since === undefined ? undefined : timestampLiteral(since);
    const limit = options.limit !== undefined && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(maxBatchSize, Math.floor(options.limit)))
      : maxBatchSize;

    const url = new URL(resume?.path ?? queryPath, `https://${config.instanceHost}`);
    if (!resume?.path) {
      const filters: string[] = [];
      if (literal) filters.push(`SystemModstamp >= ${literal}`);
      if (resume?.afterId) filters.push(`Id > '${resume.afterId}'`);
      const where = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
      url.searchParams.set("q", `SELECT ${selectedFields(config)} FROM ${config.object}${where} ORDER BY Id`);
    }
    const batchSize = resume?.path ? undefined : Math.max(200, limit);
    const { records, nextPath } = parsePage(await getJson(url, ctx, batchSize));
    const selected = records.slice(0, limit);
    const items = selected.map((record) => mapRecord(record, config, since))
      .filter((item): item is ConnectorAccount => item !== null);

    let next = nextPath;
    if (records.length > limit) {
      const locator = resume?.locator ?? parseLocator(nextPath);
      if (locator) {
        // When Salesforce sends a larger batch, resume within the same server-side result set.
        const offset = resume?.locator ? locator.offset + limit : locator.offset - records.length + limit;
        if (!Number.isSafeInteger(offset) || offset < 0) {
          throw new ConnectorError("invalid_response", "Salesforce returned an invalid query locator offset");
        }
        next = `${queryPath}/${locator.id}-${offset}`;
      } else {
        // Salesforce omits the locator when the entire query fit in its first batch.
        const last = selected.at(-1);
        if (!isRecord(last) || typeof last.Id !== "string" || !recordId.test(last.Id)) {
          throw new ConnectorError("invalid_response", "Salesforce returned an invalid record ID");
        }
        next = `after:${last.Id}`;
      }
    }
    return { items, nextCursor: next && since !== undefined ? `${next}|${since}` : next };
  },
};

export default salesforce;
