import {
  ConnectorConfigError,
  ConnectorError,
  type Connector,
  type ConnectorTicket,
} from "../types.js";
import { checkAbort, getTickets } from "./http.js";

interface FreshdeskConfig {
  subdomain: string;
  tags?: string[];
}

const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const MAX_PAGE = 300;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 30;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTag(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function isSubdomain(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && SUBDOMAIN.test(value);
}

function validateConfig(raw: unknown): FreshdeskConfig {
  if (!isRecord(raw) || Reflect.ownKeys(raw).some((key) => key !== "subdomain" && key !== "tags")) {
    throw new ConnectorConfigError("Freshdesk config accepts only subdomain and tags");
  }
  const { subdomain, tags } = raw;
  if (!Object.hasOwn(raw, "subdomain") || !isSubdomain(subdomain)) {
    throw new ConnectorConfigError("Freshdesk subdomain must be a single DNS label");
  }
  const config: FreshdeskConfig = { subdomain: subdomain.toLowerCase() };
  if (Object.hasOwn(raw, "tags")) {
    if (!Array.isArray(tags) || !Array.from(tags).every(isTag)) {
      throw new ConnectorConfigError("Freshdesk tags must be an array of non-blank tag names");
    }
    config.tags = [...tags];
  }
  return config;
}

function ticketEndpoint(config: FreshdeskConfig, page: number, pageSize: number): URL {
  const { subdomain } = config;
  if (!isSubdomain(subdomain)) throw new ConnectorConfigError("Freshdesk subdomain must be a single DNS label");
  const url = new URL(`https://${subdomain}.freshdesk.com/api/v2/tickets`);
  url.searchParams.set("page", String(page));
  url.searchParams.set("per_page", String(pageSize));
  return url;
}

function encodeCursor(page: number): string {
  return Buffer.from(String(page), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | null | undefined): number {
  if (cursor == null) return 1;
  if (/^[A-Za-z0-9_-]{2,4}$/.test(cursor)) {
    const page = Number(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Number.isInteger(page) && page >= 2 && page <= MAX_PAGE && encodeCursor(page) === cursor) return page;
  }
  throw new ConnectorError("invalid_response", "Freshdesk cursor is invalid");
}

function opaqueId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return undefined;
}

function toTicket(record: unknown, origin: string, allowlist?: ReadonlySet<string>): ConnectorTicket | undefined {
  if (!isRecord(record)) throw new ConnectorError("invalid_response", "Freshdesk returned an invalid ticket");
  if (record.spam === true || record.deleted === true) return undefined;
  const tags = Array.isArray(record.tags) ? record.tags.filter(isTag) : [];
  if (allowlist && !tags.some((tag) => allowlist.has(tag))) return undefined;

  const externalId = opaqueId(record.id);
  const { subject, created_at, description_text, requester_id } = record;
  if (!externalId || typeof subject !== "string" || typeof created_at !== "string" ||
    !Number.isFinite(Date.parse(created_at)) || (description_text != null && typeof description_text !== "string")) {
    throw new ConnectorError("invalid_response", "Freshdesk returned invalid ticket fields");
  }
  const requesterRef = opaqueId(requester_id);
  return {
    externalId,
    subject,
    body: description_text ?? "",
    url: `${origin}/a/tickets/${externalId}`,
    tags,
    createdAt: created_at,
    ...(requesterRef ? { requesterRef } : {}),
  };
}

const freshdesk: Connector<"tickets", FreshdeskConfig> = {
  id: "freshdesk",
  kind: "tickets",
  displayName: "Freshdesk",
  validateConfig,

  async check(config, ctx) {
    await getTickets(ticketEndpoint(config, 1, 1), ctx);
  },

  async list(config, ctx, { cursor, limit = DEFAULT_PAGE_SIZE, since } = {}) {
    checkAbort(ctx.signal);
    const page = decodeCursor(cursor);
    const pageSize = Number.isFinite(limit) ? Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(limit))) : DEFAULT_PAGE_SIZE;
    const url = ticketEndpoint(config, page, pageSize);
    url.searchParams.set("include", "description");
    if (since) {
      if (!Number.isFinite(since.getTime())) throw new ConnectorError("invalid_response", "Freshdesk since date is invalid");
      url.searchParams.set("updated_since", since.toISOString());
    }

    const { records, link } = await getTickets(url, ctx);
    if (records.length > pageSize) {
      throw new ConnectorError("invalid_response", "Freshdesk returned more tickets than requested");
    }
    const allowlist = config.tags ? new Set(config.tags) : undefined;
    const items: ConnectorTicket[] = [];
    for (const record of records) {
      const ticket = toTicket(record, url.origin, allowlist);
      if (ticket) items.push(ticket);
    }

    // Use the relationship as a continuation signal and build the next URL locally.
    const hasNext = /<[^>]*>\s*;\s*rel\s*=\s*(?:"next"|next)(?=\s*(?:[;,]|$))/i.test(link ?? "");
    return { items, nextCursor: hasNext && page < MAX_PAGE ? encodeCursor(page + 1) : null };
  },
};

export default freshdesk;
