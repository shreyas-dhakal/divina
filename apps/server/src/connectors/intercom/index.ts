import {
  ConnectorConfigError,
  ConnectorError,
  type Connector,
  type ConnectorContext,
  type ConnectorTicket,
} from "../types.js";
import { checkAbort, requestJson } from "./http.js";

const origins = {
  us: "https://api.intercom.io",
  eu: "https://api.eu.intercom.io",
  au: "https://api.au.intercom.io",
};

interface IntercomConfig {
  region: keyof typeof origins;
  tags?: string[];
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function validateConfig(raw: unknown): IntercomConfig {
  const config = object(raw);
  if (!config || (Object.getPrototypeOf(config) !== Object.prototype && Object.getPrototypeOf(config) !== null)) {
    throw new ConnectorConfigError("Intercom config must be an object");
  }
  if (Reflect.ownKeys(config).some((key) => key !== "region" && key !== "tags")) {
    throw new ConnectorConfigError("Intercom config contains an unknown key");
  }
  const { region, tags } = config;
  if (region !== "us" && region !== "eu" && region !== "au") {
    throw new ConnectorConfigError("Intercom region must be us, eu or au");
  }
  if (!Object.hasOwn(config, "tags")) return { region };
  if (!Array.isArray(tags) || [...tags].some((tag) => typeof tag !== "string" || !tag.trim())) {
    throw new ConnectorConfigError("Intercom tags must be an array of non-empty strings");
  }
  return { region, tags: [...new Set(tags.map((tag: string) => tag.trim()))] };
}

function invalidResponse(): never {
  throw new ConnectorError("invalid_response", "Intercom returned an unexpected response");
}

function tagNames(conversation: Record<string, unknown>): string[] {
  const tags = object(conversation.tags)?.tags;
  if (tags == null) return [];
  if (!Array.isArray(tags)) invalidResponse();
  const names = tags.map((tag: unknown) => object(tag)?.name);
  if (!names.every((name): name is string => typeof name === "string")) invalidResponse();
  return [...new Set(names)];
}

function customer(author: unknown): boolean {
  const type = object(author)?.type;
  return type === "user" || type === "lead" || type === "contact";
}

function ticket(
  detail: Record<string, unknown>,
  id: string,
  tags: string[],
  message?: Record<string, unknown>,
): ConnectorTicket {
  const created = detail.created_at;
  if (typeof created !== "number" || !Number.isSafeInteger(created) || Math.abs(created) > 8_640_000_000_000) {
    invalidResponse();
  }
  const subject = object(detail.source)?.subject;
  const authorId = object(message?.author)?.id;
  const requesterRef = typeof authorId === "string" && /^[a-z\d_-]+$/i.test(authorId) ? authorId : undefined;
  return {
    externalId: id,
    subject: typeof subject === "string" && subject.trim() ? subject.trim() : "Intercom conversation",
    body: typeof message?.body === "string" && message.redacted !== true ? message.body.trim() : "",
    tags,
    createdAt: new Date(created * 1000).toISOString(),
    ...(requesterRef ? { requesterRef } : {}),
  };
}

async function retrieve(
  ctx: ConnectorContext,
  origin: string,
  id: string,
  tags: string[],
): Promise<ConnectorTicket> {
  for (let page = 1; ; page++) {
    // Ask Intercom to strip HTML and use oldest-first parts for outbound conversations.
    const path = `/conversations/${id}?display_as=plaintext&page=${page}&per_page=50`;
    const detail = object(await requestJson(ctx, origin, path));
    if (!detail || detail.id !== id) invalidResponse();
    const source = object(detail.source);
    if (!source) invalidResponse();
    if (customer(source.author)) return ticket(detail, id, tags, source);

    const parts = object(detail.conversation_parts);
    const messages = parts?.conversation_parts;
    if (!Array.isArray(messages)) invalidResponse();
    for (const value of messages) {
      const part = object(value);
      if (part?.part_type === "comment" && customer(part.author)) return ticket(detail, id, tags, part);
    }
    // Intercom's next link only indicates another page. Construct the next request locally.
    const next = object(parts?.pages)?.next;
    if (next == null) return ticket(detail, id, tags);
    if (typeof next !== "string" || !next || messages.length === 0) invalidResponse();
  }
}

const intercom: Connector<"tickets", IntercomConfig> = {
  id: "intercom",
  kind: "tickets",
  displayName: "Intercom",
  validateConfig,
  async check(config, ctx) {
    const response = object(await requestJson(ctx, origins[config.region], "/conversations?per_page=1"));
    if (!Array.isArray(response?.conversations)) invalidResponse();
  },
  async list(config, ctx, options = {}) {
    checkAbort(ctx.signal);
    const origin = origins[config.region];
    const since = options.since ? Math.ceil(options.since.getTime() / 1000) : 0;
    if (!Number.isFinite(since)) throw new ConnectorConfigError("Intercom since must be a valid date");
    const limit = options.limit !== undefined && Number.isFinite(options.limit) ? Math.floor(options.limit) : 20;
    const perPage = Math.min(150, Math.max(1, limit));
    const response = object(await requestJson(ctx, origin, "/conversations/search", {
      query: { field: "updated_at", operator: ">=", value: since },
      pagination: { per_page: perPage, ...(options.cursor != null ? { starting_after: options.cursor } : {}) },
    }));
    if (!response || !Array.isArray(response.conversations)) invalidResponse();
    const next = object(response.pages)?.next;
    const cursor = object(next)?.starting_after;
    if (next != null && (typeof cursor !== "string" || !cursor)) invalidResponse();

    const allowed = config.tags && new Set(config.tags);
    const items: ConnectorTicket[] = [];
    for (const value of response.conversations.slice(0, perPage)) {
      const conversation = object(value);
      if (!conversation || typeof conversation.id !== "string" || !/^\d+$/.test(conversation.id)) invalidResponse();
      const tags = tagNames(conversation);
      if (!allowed || tags.some((tag) => allowed.has(tag))) {
        items.push(await retrieve(ctx, origin, conversation.id, tags));
      }
    }
    return { items, nextCursor: typeof cursor === "string" ? cursor : null };
  },
};

export default intercom;
