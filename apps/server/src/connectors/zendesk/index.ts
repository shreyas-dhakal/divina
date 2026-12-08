import {
  ConnectorConfigError,
  ConnectorError,
  type Connector,
  type ConnectorContext,
  type ConnectorTicket,
  type ListOptions,
  type Page,
} from "../types.js";

export interface ZendeskConfig {
  /** Zendesk account subdomain, i.e. the `acme` in https://acme.zendesk.com. */
  subdomain: string;
  /** When set, only tickets carrying at least one of these tags are emitted. */
  tags?: string[];
}

const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TAG_RE = /^[^\s,]{1,100}$/u;
const MAX_TAGS = 100;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000; // documented maximum page size of the incremental export
const MAX_ATTEMPTS = 4;
const MAX_RETRY_WAIT_MS = 30_000;
const MAX_CURSOR_LENGTH = 2048;
const MAX_BODY_CHARS = 20_000;

function validateConfig(raw: unknown): ZendeskConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConnectorConfigError("zendesk config must be an object");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "subdomain" && key !== "tags") throw new ConnectorConfigError(`unknown config key: ${key}`);
  }
  if (typeof obj.subdomain !== "string") throw new ConnectorConfigError("subdomain is required");
  const subdomain = obj.subdomain.trim().toLowerCase();
  if (!SUBDOMAIN_RE.test(subdomain)) {
    throw new ConnectorConfigError("subdomain must be a bare Zendesk subdomain (letters, digits, hyphens)");
  }
  const config: ZendeskConfig = { subdomain };
  if (obj.tags !== undefined) {
    if (!Array.isArray(obj.tags) || obj.tags.length > MAX_TAGS) {
      throw new ConnectorConfigError(`tags must be an array of at most ${MAX_TAGS} strings`);
    }
    const tags = obj.tags.map((t) => {
      if (typeof t !== "string" || !TAG_RE.test(t)) throw new ConnectorConfigError("tags must be non-empty strings without spaces or commas");
      return t;
    });
    config.tags = [...new Set(tags)];
  }
  return config;
}

function authHeader(ctx: ConnectorContext): string {
  const email = ctx.credentials.extra?.email;
  if (!email || !ctx.credentials.token) {
    throw new ConnectorError("auth_failed", "zendesk credentials require an API token and extra.email");
  }
  // Zendesk API-token auth: Basic base64("{email}/token:{api_token}").
  return `Basic ${Buffer.from(`${email}/token:${ctx.credentials.token}`, "utf8").toString("base64")}`;
}

function parseRetryAfter(value: string | null, now: Date): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  if (Number.isFinite(at)) return Math.max(0, at - now.getTime());
  return undefined;
}

function abortError(): ConnectorError {
  return new ConnectorError("aborted", "zendesk request aborted");
}

async function request(url: string, ctx: ConnectorContext): Promise<unknown> {
  const headers = { Authorization: authHeader(ctx), Accept: "application/json" };
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = ctx.now ?? (() => new Date());
  for (let attempt = 1; ; attempt++) {
    if (ctx.signal?.aborted) throw abortError();
    let res: Response;
    try {
      res = await ctx.fetch(url, { method: "GET", headers, signal: ctx.signal, redirect: "error" });
    } catch {
      if (ctx.signal?.aborted) throw abortError();
      if (attempt >= MAX_ATTEMPTS) throw new ConnectorError("upstream_error", "zendesk request failed (network error)");
      await sleep(backoff(attempt));
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new ConnectorError("auth_failed", `zendesk rejected the credentials (HTTP ${res.status})`);
    }
    if (res.status === 404) throw new ConnectorError("not_found", "zendesk resource not found (check subdomain)");
    if (res.status === 429 || res.status >= 500) {
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), now());
      if (attempt >= MAX_ATTEMPTS) {
        throw new ConnectorError(
          res.status === 429 ? "rate_limited" : "upstream_error",
          `zendesk returned HTTP ${res.status} after ${attempt} attempts`,
          retryAfterMs,
        );
      }
      await sleep(Math.min(retryAfterMs ?? backoff(attempt), MAX_RETRY_WAIT_MS));
      continue;
    }
    if (!res.ok) throw new ConnectorError("upstream_error", `zendesk returned HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new ConnectorError("invalid_response", "zendesk returned a non-JSON body");
    }
  }
}

function backoff(attempt: number): number {
  return Math.min(500 * 2 ** (attempt - 1), MAX_RETRY_WAIT_MS);
}

function base(config: ZendeskConfig): string {
  return `https://${config.subdomain}.zendesk.com`;
}

async function check(config: ZendeskConfig, ctx: ConnectorContext): Promise<void> {
  const data = await request(`${base(config)}/api/v2/users/me.json`, ctx);
  if (typeof data !== "object" || data === null || !("user" in data)) {
    throw new ConnectorError("invalid_response", "zendesk /users/me returned an unexpected shape");
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function mapTicket(raw: unknown, config: ZendeskConfig): ConnectorTicket | null {
  if (typeof raw !== "object" || raw === null) throw new ConnectorError("invalid_response", "zendesk ticket is not an object");
  const t = raw as Record<string, unknown>;
  if (typeof t.id !== "number" && typeof t.id !== "string") throw new ConnectorError("invalid_response", "zendesk ticket has no id");
  if (t.status === "deleted") return null;
  const tags = Array.isArray(t.tags) ? t.tags.filter((x): x is string => typeof x === "string") : [];
  if (config.tags && config.tags.length > 0 && !tags.some((x) => config.tags!.includes(x))) return null;
  const id = String(t.id);
  const ticket: ConnectorTicket = {
    externalId: id,
    subject: str(t.subject) ?? "",
    body: (str(t.description) ?? "").slice(0, MAX_BODY_CHARS),
    // The ticket object only carries the API `url`; build the agent-UI link from the id.
    url: `${base(config)}/agent/tickets/${encodeURIComponent(id)}`,
    tags,
    createdAt: str(t.created_at) ?? "",
  };
  if (typeof t.requester_id === "number" || typeof t.requester_id === "string") {
    ticket.requesterRef = String(t.requester_id);
  }
  return ticket;
}

async function list(config: ZendeskConfig, ctx: ConnectorContext, options: ListOptions = {}): Promise<Page<ConnectorTicket>> {
  const params = new URLSearchParams();
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  params.set("per_page", String(limit));
  if (options.cursor) {
    if (options.cursor.length > MAX_CURSOR_LENGTH) throw new ConnectorError("invalid_response", "cursor too long");
    // Subsequent requests send only the cursor; start_time is for the first request.
    params.set("cursor", options.cursor);
  } else {
    params.set("start_time", String(options.since ? Math.floor(options.since.getTime() / 1000) : 0));
  }
  const data = await request(`${base(config)}/api/v2/incremental/tickets/cursor.json?${params.toString()}`, ctx);
  if (typeof data !== "object" || data === null || !Array.isArray((data as { tickets?: unknown }).tickets)) {
    throw new ConnectorError("invalid_response", "zendesk incremental tickets response missing tickets[]");
  }
  const body = data as { tickets: unknown[]; after_cursor?: unknown; end_of_stream?: unknown };
  const items: ConnectorTicket[] = [];
  for (const raw of body.tickets) {
    const mapped = mapTicket(raw, config);
    if (mapped) items.push(mapped);
  }
  const next = typeof body.after_cursor === "string" && body.after_cursor && body.end_of_stream !== true ? body.after_cursor : null;
  return { items, nextCursor: next };
}

const zendesk: Connector<"tickets", ZendeskConfig> = {
  id: "zendesk",
  kind: "tickets",
  displayName: "Zendesk Support",
  validateConfig,
  check,
  list,
};

export default zendesk;
