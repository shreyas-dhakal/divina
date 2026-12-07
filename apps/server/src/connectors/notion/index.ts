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
import { notionRequest } from "./http.js";
import { blocksToMarkdown, richTextToPlain, type NotionBlock } from "./markdown.js";

export interface NotionConfig {
  /** Sync every page of this database. Exactly one of databaseId / rootPageId. */
  databaseId?: string;
  /** Sync this page plus its direct child pages. */
  rootPageId?: string;
  /** Block nesting depth fetched below a page (1 = top-level blocks only). */
  maxDepth: number;
}

const ALLOWED_KEYS = new Set(["databaseId", "rootPageId", "maxDepth"]);
const DEFAULT_MAX_DEPTH = 3;
const MAX_MAX_DEPTH = 10;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100; // Notion page_size cap
const MAX_BLOCKS_PER_PAGE = 5000;
const MAX_CURSOR_LENGTH = 512;
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

function normaliseId(value: unknown, key: string): string {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new ConnectorConfigError(`${key} must be a Notion UUID (with or without dashes)`);
  }
  const h = value.replace(/-/g, "").toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function validateConfig(raw: unknown): NotionConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConnectorConfigError("config must be an object");
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) throw new ConnectorConfigError(`Unknown config key: ${key}`);
  }
  const hasDb = obj.databaseId !== undefined;
  const hasRoot = obj.rootPageId !== undefined;
  if (hasDb === hasRoot) throw new ConnectorConfigError("Provide exactly one of databaseId or rootPageId");

  let maxDepth = DEFAULT_MAX_DEPTH;
  if (obj.maxDepth !== undefined) {
    if (!Number.isInteger(obj.maxDepth) || (obj.maxDepth as number) < 1 || (obj.maxDepth as number) > MAX_MAX_DEPTH) {
      throw new ConnectorConfigError(`maxDepth must be an integer between 1 and ${MAX_MAX_DEPTH}`);
    }
    maxDepth = obj.maxDepth as number;
  }
  return hasDb
    ? { databaseId: normaliseId(obj.databaseId, "databaseId"), maxDepth }
    : { rootPageId: normaliseId(obj.rootPageId, "rootPageId"), maxDepth };
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || !v) throw new ConnectorError("invalid_response", `Notion response missing ${what}`);
  return v;
}

function parseList(raw: unknown): { results: Record<string, unknown>[]; nextCursor: string | null } {
  const body = rec(raw);
  if (!Array.isArray(body.results)) throw new ConnectorError("invalid_response", "Notion list response has no results");
  const next = body.has_more === true && typeof body.next_cursor === "string" ? body.next_cursor : null;
  return { results: body.results.map(rec), nextCursor: next };
}

function checkCursor(cursor: string | null | undefined): string | undefined {
  if (cursor === null || cursor === undefined || cursor === "") return undefined;
  if (typeof cursor !== "string" || cursor.length > MAX_CURSOR_LENGTH) {
    throw new ConnectorError("invalid_response", "Invalid cursor");
  }
  return cursor;
}

function pageTitle(page: Record<string, unknown>): string {
  for (const prop of Object.values(rec(page.properties))) {
    const p = rec(prop);
    if (p.type === "title") return richTextToPlain(p.title).trim() || "Untitled";
  }
  return "Untitled";
}

function pageUrl(id: string): string {
  return `https://www.notion.so/${id.replace(/-/g, "")}`;
}

/** Fetch all blocks under `blockId`, recursing into children down to `maxDepth` levels. */
async function fetchBlocks(
  ctx: ConnectorContext,
  blockId: string,
  depth: number,
  maxDepth: number,
  budget: { remaining: number },
): Promise<NotionBlock[]> {
  const blocks: NotionBlock[] = [];
  let cursor: string | undefined;
  do {
    const qs = new URLSearchParams({ page_size: "100" });
    if (cursor) qs.set("start_cursor", cursor);
    const { results, nextCursor } = parseList(
      await notionRequest(ctx, "GET", `/v1/blocks/${encodeURIComponent(blockId)}/children?${qs.toString()}`),
    );
    for (const r of results) {
      if (budget.remaining <= 0) return blocks;
      budget.remaining--;
      const block = { ...r, id: str(r.id, "block id"), type: str(r.type, "block type") } as NotionBlock;
      // Child pages and databases are separate documents; do not inline them.
      const inlinable = block.type !== "child_page" && block.type !== "child_database";
      if (block.has_children === true && inlinable && depth < maxDepth) {
        block.children = await fetchBlocks(ctx, block.id, depth + 1, maxDepth, budget);
      }
      blocks.push(block);
    }
    cursor = nextCursor ?? undefined;
  } while (cursor);
  return blocks;
}

async function toDocument(
  ctx: ConnectorContext,
  config: NotionConfig,
  meta: { id: string; title: string; url?: string; updatedAt: string },
): Promise<ConnectorDocument> {
  const blocks = await fetchBlocks(ctx, meta.id, 1, config.maxDepth, { remaining: MAX_BLOCKS_PER_PAGE });
  const text = blocksToMarkdown(blocks);
  return {
    externalId: meta.id,
    title: meta.title,
    url: meta.url,
    text,
    mimeType: "text/markdown",
    updatedAt: meta.updatedAt,
    contentHash: createHash("sha256").update(text).digest("hex"),
  };
}

function pageMeta(page: Record<string, unknown>) {
  const id = str(page.id, "page id");
  return {
    id,
    title: pageTitle(page),
    url: typeof page.url === "string" ? page.url : pageUrl(id),
    updatedAt: str(page.last_edited_time, "last_edited_time"),
  };
}

function isAfter(iso: string, since: Date | undefined): boolean {
  return !since || Date.parse(iso) >= since.getTime();
}

const notion: Connector<"documents", NotionConfig> = {
  id: "notion",
  kind: "documents",
  displayName: "Notion",

  validateConfig,

  async check(_config, ctx) {
    await notionRequest(ctx, "GET", "/v1/users/me");
  },

  async list(config, ctx, options: ListOptions = {}): Promise<Page<ConnectorDocument>> {
    const cursor = checkCursor(options.cursor);
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
    const docs: ConnectorDocument[] = [];

    if (config.databaseId) {
      const body: Record<string, unknown> = {
        page_size: limit,
        sorts: [{ timestamp: "last_edited_time", direction: "ascending" }],
      };
      if (cursor) body.start_cursor = cursor;
      if (options.since) {
        body.filter = { timestamp: "last_edited_time", last_edited_time: { on_or_after: options.since.toISOString() } };
      }
      const { results, nextCursor } = parseList(
        await notionRequest(ctx, "POST", `/v1/databases/${encodeURIComponent(config.databaseId)}/query`, body),
      );
      for (const page of results) {
        if (page.object !== undefined && page.object !== "page") continue;
        if (page.archived === true || page.in_trash === true) continue;
        docs.push(await toDocument(ctx, config, pageMeta(page)));
      }
      return { items: docs, nextCursor };
    }

    const rootId = config.rootPageId!;
    const childrenStart = "divina:notion:children-start";
    // The root page itself is emitted with the first page of results only.
    if (!cursor) {
      const root = rec(await notionRequest(ctx, "GET", `/v1/pages/${encodeURIComponent(rootId)}`));
      const meta = pageMeta(root);
      if (root.archived !== true && isAfter(meta.updatedAt, options.since)) docs.push(await toDocument(ctx, config, meta));
    }
    if (docs.length === limit) return { items: docs, nextCursor: childrenStart };
    const qs = new URLSearchParams({ page_size: String(limit - docs.length) });
    if (cursor && cursor !== childrenStart) qs.set("start_cursor", cursor);
    const { results, nextCursor } = parseList(
      await notionRequest(ctx, "GET", `/v1/blocks/${encodeURIComponent(rootId)}/children?${qs.toString()}`),
    );
    for (const block of results) {
      if (block.type !== "child_page" || block.archived === true) continue;
      const id = str(block.id, "child page id");
      const updatedAt = str(block.last_edited_time, "last_edited_time");
      if (!isAfter(updatedAt, options.since)) continue;
      docs.push(
        await toDocument(ctx, config, {
          id,
          title: richTextToPlain([{ plain_text: rec(block.child_page).title }]).trim() || "Untitled",
          url: pageUrl(id),
          updatedAt,
        }),
      );
    }
    return { items: docs, nextCursor };
  },
};

export default notion;
