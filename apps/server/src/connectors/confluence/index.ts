import { createHash } from "node:crypto";
import {
  ConnectorConfigError,
  ConnectorError,
  type Connector,
  type ConnectorContext,
  type ConnectorDocument,
  type ListOptions,
  type Page,
} from "../types.js";
import { storageToMarkdown } from "./storage-to-markdown.js";

export interface ConfluenceConfig {
  /** Atlassian Cloud site subdomain, for example "acme" for https://acme.atlassian.net. */
  site: string;
  spaceKey?: string;
  spaceId?: string;
  /** Keep only pages carrying at least one of these labels (case-insensitive). */
  labels?: string[];
}

const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SPACE_KEY = /^[~A-Za-z0-9][A-Za-z0-9_-]{0,254}$/;
const SPACE_ID = /^\d{1,19}$/;
const LABEL = /^[^\s,;:&?#/\\<>"'`]{1,255}$/u;
const CURSOR = /^[A-Za-z0-9_\-.=+/%:~]{1,4096}$/;
const KEYS = new Set(["site", "spaceKey", "spaceId", "labels"]);

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 250;
const MAX_ATTEMPTS = 4;
const MAX_BACKOFF_MS = 30_000;
const MAX_LABELS = 25;

function validateConfig(raw: unknown): ConfluenceConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConnectorConfigError("config must be an object");
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KEYS.has(k)) throw new ConnectorConfigError(`unknown config key: ${k}`);

  if (typeof o.site !== "string") throw new ConnectorConfigError("site is required");
  let site = o.site.trim().toLowerCase();
  if (site.endsWith(".atlassian.net")) site = site.slice(0, -".atlassian.net".length);
  if (!SUBDOMAIN.test(site)) throw new ConnectorConfigError("site must be an Atlassian Cloud subdomain (<site>.atlassian.net)");

  const cfg: ConfluenceConfig = { site };
  if (o.spaceKey !== undefined) {
    if (typeof o.spaceKey !== "string" || !SPACE_KEY.test(o.spaceKey)) throw new ConnectorConfigError("spaceKey is invalid");
    cfg.spaceKey = o.spaceKey;
  }
  if (o.spaceId !== undefined) {
    const id = typeof o.spaceId === "number" ? String(o.spaceId) : o.spaceId;
    if (typeof id !== "string" || !SPACE_ID.test(id)) throw new ConnectorConfigError("spaceId must be a numeric id");
    cfg.spaceId = id;
  }
  if (cfg.spaceKey !== undefined && cfg.spaceId !== undefined) throw new ConnectorConfigError("set only one of spaceKey or spaceId");
  if (o.labels !== undefined) {
    if (!Array.isArray(o.labels) || o.labels.length > MAX_LABELS) throw new ConnectorConfigError(`labels must be an array of at most ${MAX_LABELS} strings`);
    const labels: string[] = [];
    for (const l of o.labels) {
      if (typeof l !== "string" || !LABEL.test(l)) throw new ConnectorConfigError("labels contains an invalid label");
      labels.push(l.toLowerCase());
    }
    if (labels.length) cfg.labels = [...new Set(labels)];
  }
  return cfg;
}

function authHeader(ctx: ConnectorContext): string {
  const email = ctx.credentials.extra?.["email"];
  if (!email || !ctx.credentials.token) throw new ConnectorError("auth_failed", "Confluence credentials need an API token and extra.email");
  return `Basic ${Buffer.from(`${email}:${ctx.credentials.token}`, "utf8").toString("base64")}`;
}

function parseRetryAfter(v: string | null, now: Date): number | undefined {
  if (!v) return undefined;
  if (/^\d+(\.\d+)?$/.test(v.trim())) return Math.round(Number(v) * 1000);
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, t - now.getTime());
}

function aborted(): ConnectorError {
  return new ConnectorError("aborted", "Confluence request aborted");
}

async function getJson(cfg: ConfluenceConfig, ctx: ConnectorContext, path: string, params: Record<string, string | undefined>): Promise<unknown> {
  const url = new URL(`https://${cfg.site}.atlassian.net${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  const auth = authHeader(ctx);
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = ctx.now ?? (() => new Date());

  for (let attempt = 1; ; attempt++) {
    if (ctx.signal?.aborted) throw aborted();
    let res: Response;
    try {
      res = await ctx.fetch(url.toString(), {
        method: "GET",
        headers: { Authorization: auth, Accept: "application/json" },
        redirect: "error",
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    } catch {
      if (ctx.signal?.aborted) throw aborted();
      // Never include the underlying error text: it may echo request details.
      throw new ConnectorError("upstream_error", "Confluence request failed");
    }
    const status = res.status;
    if (status >= 200 && status < 300) {
      try {
        return await res.json();
      } catch {
        throw new ConnectorError("invalid_response", "Confluence returned a non-JSON body");
      }
    }
    if (status === 401 || status === 403) throw new ConnectorError("auth_failed", `Confluence rejected the credentials (HTTP ${status})`);
    if (status === 404) throw new ConnectorError("not_found", "Confluence resource not found");
    if (status === 429 || status >= 500) {
      const retryAfter = parseRetryAfter(res.headers.get("retry-after"), now());
      if (attempt >= MAX_ATTEMPTS) {
        if (status === 429) throw new ConnectorError("rate_limited", "Confluence rate limit exceeded", retryAfter);
        throw new ConnectorError("upstream_error", `Confluence upstream error (HTTP ${status})`, retryAfter);
      }
      const wait = Math.min(retryAfter ?? 500 * 2 ** (attempt - 1), MAX_BACKOFF_MS);
      await sleep(wait);
      continue;
    }
    throw new ConnectorError("upstream_error", `Unexpected Confluence response (HTTP ${status})`);
  }
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

async function resolveSpaceId(cfg: ConfluenceConfig, ctx: ConnectorContext): Promise<string | undefined> {
  if (cfg.spaceId) return cfg.spaceId;
  if (!cfg.spaceKey) return undefined;
  const body = obj(await getJson(cfg, ctx, "/wiki/api/v2/spaces", { keys: cfg.spaceKey, limit: "1" }));
  const first = obj(Array.isArray(body?.["results"]) ? body["results"][0] : undefined);
  const id = first && (typeof first["id"] === "string" || typeof first["id"] === "number") ? String(first["id"]) : undefined;
  if (!id) throw new ConnectorError("not_found", "Confluence space not found");
  return id;
}

function cursorFromNext(next: unknown): string | null {
  const s = str(next);
  if (!s) return null;
  try {
    const c = new URL(s, "https://x.invalid").searchParams.get("cursor");
    return c && CURSOR.test(c) ? c : null;
  } catch {
    return null;
  }
}

async function hasLabel(cfg: ConfluenceConfig, ctx: ConnectorContext, pageId: string, wanted: string[]): Promise<boolean> {
  const body = obj(await getJson(cfg, ctx, `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/labels`, { limit: "250" }));
  const results = Array.isArray(body?.["results"]) ? body["results"] : [];
  return results.some((r) => {
    const name = str(obj(r)?.["name"]);
    return name !== undefined && wanted.includes(name.toLowerCase());
  });
}

function mapPage(p: Record<string, unknown>, base: string): ConnectorDocument {
  const id = typeof p["id"] === "string" || typeof p["id"] === "number" ? String(p["id"]) : undefined;
  const title = str(p["title"]);
  if (!id || !title) throw new ConnectorError("invalid_response", "Confluence page is missing id or title");
  const updatedAt = str(obj(p["version"])?.["createdAt"]) ?? str(p["createdAt"]);
  if (!updatedAt || Number.isNaN(Date.parse(updatedAt))) throw new ConnectorError("invalid_response", "Confluence page has no valid version.createdAt");
  const storage = str(obj(obj(p["body"])?.["storage"])?.["value"]) ?? "";
  const text = storageToMarkdown(storage);
  const webui = str(obj(p["_links"])?.["webui"]);
  const doc: ConnectorDocument = {
    externalId: id,
    title,
    text,
    mimeType: "text/markdown",
    updatedAt: new Date(updatedAt).toISOString(),
    contentHash: createHash("sha256").update(text).digest("hex"),
  };
  if (webui && webui.startsWith("/")) doc.url = `${base}${webui}`;
  return doc;
}

const connector: Connector<"documents", ConfluenceConfig> = {
  id: "confluence",
  kind: "documents",
  displayName: "Confluence Cloud",
  validateConfig,

  async check(config, ctx) {
    // Cheapest authenticated call: one space.
    await getJson(config, ctx, "/wiki/api/v2/spaces", { limit: "1" });
  },

  async list(config, ctx, options: ListOptions = {}): Promise<Page<ConnectorDocument>> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    if (options.cursor != null && !CURSOR.test(options.cursor)) throw new ConnectorError("invalid_response", "Invalid cursor");
    const spaceId = await resolveSpaceId(config, ctx);
    const body = obj(
      await getJson(config, ctx, "/wiki/api/v2/pages", {
        "body-format": "storage",
        limit: String(limit),
        "space-id": spaceId,
        // Newest first so `since` can stop early; the v2 pages endpoint has no modified-since filter.
        sort: options.since ? "-modified-date" : undefined,
        cursor: options.cursor ?? undefined,
      }),
    );
    if (!body || !Array.isArray(body["results"])) throw new ConnectorError("invalid_response", "Confluence pages response malformed");
    const links = obj(body["_links"]);
    const base = (str(links?.["base"]) ?? "").startsWith(`https://${config.site}.atlassian.net/`)
      ? (str(links?.["base"]) as string).replace(/\/$/, "")
      : `https://${config.site}.atlassian.net/wiki`;

    const sinceMs = options.since?.getTime();
    const items: ConnectorDocument[] = [];
    let reachedOlder = false;
    for (const r of body["results"]) {
      const p = obj(r);
      if (!p) throw new ConnectorError("invalid_response", "Confluence page entry malformed");
      if (ctx.signal?.aborted) throw aborted();
      const doc = mapPage(p, base);
      if (sinceMs !== undefined && Date.parse(doc.updatedAt) < sinceMs) {
        reachedOlder = true;
        break;
      }
      if (config.labels && !(await hasLabel(config, ctx, doc.externalId, config.labels))) continue;
      items.push(doc);
    }
    return { items, nextCursor: reachedOlder ? null : cursorFromNext(links?.["next"]) };
  },
};

export default connector;
