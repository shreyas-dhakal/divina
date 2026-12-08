import {
  ConnectorConfigError,
  ConnectorError,
  type Connector,
  type ConnectorAccount,
  type ConnectorContext,
  type ListOptions,
  type Page,
} from "../types.js";

/** Fixed official API host. Never configurable. */
const API_HOST = "https://api.hubapi.com";
const LIST_MAX = 100; // GET /crm/v3/objects/companies caps limit at 100
const SEARCH_MAX = 200; // POST .../search caps limit at 200
const DEFAULT_LIMIT = 100;
const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 500;
const MAX_WAIT_MS = 30_000;
const ATTRIBUTE_KEYS = ["plan", "segment", "region"] as const;
const PROPERTY_NAME = /^[a-z][a-z0-9_]{0,99}$/;
const CURSOR = /^[A-Za-z0-9_\-=.]{1,200}$/;
const MAX_ATTR_LEN = 200;

export interface HubspotConfig {
  /** HubSpot property name -> Divina attribute key (plan, segment, region). */
  attributeMap: Record<string, (typeof ATTRIBUTE_KEYS)[number]>;
  /** When true (default) displayName is omitted. */
  opaque: boolean;
}

function validateConfig(raw: unknown): HubspotConfig {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ConnectorConfigError("config must be an object");
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "attributeMap" && key !== "opaque") throw new ConnectorConfigError(`unknown config key: ${key.slice(0, 40)}`);
  }
  const opaque = obj.opaque === undefined ? true : obj.opaque;
  if (typeof opaque !== "boolean") throw new ConnectorConfigError("opaque must be a boolean");
  const rawMap = obj.attributeMap === undefined ? {} : obj.attributeMap;
  if (typeof rawMap !== "object" || rawMap === null || Array.isArray(rawMap)) {
    throw new ConnectorConfigError("attributeMap must be an object");
  }
  const attributeMap: HubspotConfig["attributeMap"] = {};
  const entries = Object.entries(rawMap as Record<string, unknown>);
  if (entries.length > 20) throw new ConnectorConfigError("attributeMap has too many entries");
  const seen = new Set<string>();
  for (const [prop, attr] of entries) {
    if (!PROPERTY_NAME.test(prop)) throw new ConnectorConfigError("attributeMap key is not a valid HubSpot property name");
    if (typeof attr !== "string" || !(ATTRIBUTE_KEYS as readonly string[]).includes(attr)) {
      throw new ConnectorConfigError(`attributeMap values must be one of: ${ATTRIBUTE_KEYS.join(", ")}`);
    }
    if (seen.has(attr)) throw new ConnectorConfigError("attributeMap maps two properties to the same attribute");
    seen.add(attr);
    attributeMap[prop] = attr as (typeof ATTRIBUTE_KEYS)[number];
  }
  return { attributeMap, opaque };
}

function throwIfAborted(ctx: ConnectorContext): void {
  if (ctx.signal?.aborted) throw new ConnectorError("aborted", "request aborted");
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(res: Response, now: Date): number | undefined {
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_WAIT_MS);
  const at = Date.parse(h);
  if (Number.isFinite(at)) return Math.min(Math.max(at - now.getTime(), 0), MAX_WAIT_MS);
  return undefined;
}

async function request(ctx: ConnectorContext, path: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<unknown> {
  const sleep = ctx.sleep ?? defaultSleep;
  const now = ctx.now ?? (() => new Date());
  const headers: Record<string, string> = { authorization: `Bearer ${ctx.credentials.token}`, accept: "application/json" };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(ctx);
    let res: Response;
    try {
      res = await ctx.fetch(`${API_HOST}${path}`, { method: init.method, headers, body, signal: ctx.signal, redirect: "error" });
    } catch (e) {
      if (ctx.signal?.aborted || (e instanceof Error && e.name === "AbortError")) throw new ConnectorError("aborted", "request aborted");
      throw new ConnectorError("upstream_error", "network error contacting HubSpot");
    }
    if (res.status === 401 || res.status === 403) throw new ConnectorError("auth_failed", `HubSpot rejected the credentials (HTTP ${res.status})`);
    if (res.status === 404) throw new ConnectorError("not_found", "HubSpot resource not found");
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable) {
      const hinted = retryAfterMs(res, now());
      if (attempt >= MAX_RETRIES) {
        if (res.status === 429) throw new ConnectorError("rate_limited", "HubSpot rate limit exceeded", hinted);
        throw new ConnectorError("upstream_error", `HubSpot server error (HTTP ${res.status})`);
      }
      const wait = hinted ?? Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_WAIT_MS);
      await sleep(wait);
      continue;
    }
    if (!res.ok) throw new ConnectorError("upstream_error", `unexpected HubSpot response (HTTP ${res.status})`);
    try {
      return await res.json();
    } catch {
      throw new ConnectorError("invalid_response", "HubSpot returned a non-JSON body");
    }
  }
}

function properties(config: HubspotConfig): string[] {
  const props = new Set(Object.keys(config.attributeMap));
  if (!config.opaque) props.add("name");
  return [...props];
}

function mapCompany(raw: unknown, config: HubspotConfig): ConnectorAccount {
  if (typeof raw !== "object" || raw === null) throw new ConnectorError("invalid_response", "company is not an object");
  const rec = raw as { id?: unknown; updatedAt?: unknown; properties?: unknown };
  if (typeof rec.id !== "string" || rec.id === "") throw new ConnectorError("invalid_response", "company is missing an id");
  const props = (typeof rec.properties === "object" && rec.properties !== null ? rec.properties : {}) as Record<string, unknown>;
  const attributes: Record<string, string> = {};
  for (const [prop, attr] of Object.entries(config.attributeMap)) {
    const v = props[prop];
    if (typeof v === "string" && v.trim() !== "") attributes[attr] = v.trim().slice(0, MAX_ATTR_LEN);
  }
  const account: ConnectorAccount = { externalRef: rec.id, attributes };
  if (!config.opaque && typeof props.name === "string" && props.name.trim() !== "") account.displayName = props.name.trim().slice(0, MAX_ATTR_LEN);
  const updated = typeof rec.updatedAt === "string" ? rec.updatedAt : typeof props.hs_lastmodifieddate === "string" ? props.hs_lastmodifieddate : undefined;
  if (updated && Number.isFinite(Date.parse(updated))) account.updatedAt = new Date(updated).toISOString();
  return account;
}

function parsePage(json: unknown, config: HubspotConfig): Page<ConnectorAccount> {
  if (typeof json !== "object" || json === null || !Array.isArray((json as { results?: unknown }).results)) {
    throw new ConnectorError("invalid_response", "HubSpot response has no results array");
  }
  const body = json as { results: unknown[]; paging?: { next?: { after?: unknown } } };
  const after = body.paging?.next?.after;
  const nextCursor = typeof after === "string" && after !== "" ? after : null;
  if (nextCursor !== null && !CURSOR.test(nextCursor)) throw new ConnectorError("invalid_response", "HubSpot returned an unusable paging cursor");
  return { items: body.results.map((r) => mapCompany(r, config)), nextCursor };
}

const connector: Connector<"accounts", HubspotConfig> = {
  id: "hubspot",
  kind: "accounts",
  displayName: "HubSpot companies",
  validateConfig,
  async check(_config, ctx) {
    await request(ctx, "/crm/v3/objects/companies?limit=1", { method: "GET" });
  },
  async list(config, ctx, options: ListOptions = {}) {
    const cursor = options.cursor ?? undefined;
    if (cursor !== undefined && !CURSOR.test(cursor)) throw new ConnectorError("invalid_response", "invalid cursor");
    const props = properties(config);
    if (options.since) {
      const ms = options.since.getTime();
      if (!Number.isFinite(ms)) throw new ConnectorConfigError("since is not a valid date");
      const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIMIT, SEARCH_MAX));
      const body: Record<string, unknown> = {
        filterGroups: [{ filters: [{ propertyName: "hs_lastmodifieddate", operator: "GTE", value: String(ms) }] }],
        sorts: [{ propertyName: "hs_lastmodifieddate", direction: "ASCENDING" }],
        properties: props,
        limit,
      };
      if (cursor) body.after = cursor;
      return parsePage(await request(ctx, "/crm/v3/objects/companies/search", { method: "POST", body }), config);
    }
    const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIMIT, LIST_MAX));
    const q = new URLSearchParams({ limit: String(limit) });
    if (props.length > 0) q.set("properties", props.join(","));
    if (cursor) q.set("after", cursor);
    return parsePage(await request(ctx, `/crm/v3/objects/companies?${q.toString()}`, { method: "GET" }), config);
  },
};

export default connector;
