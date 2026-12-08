import { createHash } from "node:crypto";
import {
  ConnectorConfigError,
  ConnectorError,
  type Connector,
  type ConnectorContext,
  type ConnectorDocument,
  type ListOptions,
} from "../types.js";
import { docxText } from "./docx.js";
import { GRAPH, checkAbort, download, getJson, invalidResponse, isRecord } from "./http.js";

const FORMATS = [".txt", ".md", ".docx"] as const;
type Extension = typeof FORMATS[number];
type Config = {
  folderPath: string;
  extensions: Extension[];
} & ({ siteId: string; driveId?: never } | { driveId: string; siteId?: never });

const CONFIG_KEYS = new Set(["siteId", "driveId", "folderPath", "extensions"]);
const OPAQUE_ID = /^[\w!-][\w.!-]{0,511}$/;
const SITE_ID = /^[\w!-][\w.!-]{0,253}(?:,[\w!-][\w.!-]{0,127},[\w!-][\w.!-]{0,127})?$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_CURSOR_LENGTH = 32_768;
const ITEM_FIELDS = "id,name,file,folder,deleted,lastModifiedDateTime,parentReference,webUrl";
const DRIVE_ROUTE = "/(?:drives/[^/]+|sites/[^/]+/drive)";
const CHILDREN_ROUTE = new RegExp("^/v1\\.0" + DRIVE_ROUTE + "/(?:root|items/[^/]+|root:/[^?#]+:)/children$");
const DELTA_ROUTE = new RegExp("^/v1\\.0" + DRIVE_ROUTE + "/(?:root/)?delta(?:\\([^/]*\\))?$");

function extension(value: string): Extension | undefined {
  return FORMATS.find((format) => format === value.toLowerCase());
}

function folderPath(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 1024 || /[\\:*?"<>|\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(raw)) {
    throw new ConnectorConfigError("folderPath must be a drive-relative folder path");
  }
  if (raw === "" || raw === "/") return "";
  const path = raw.replace(/^\//, "").replace(/\/$/, "");
  if (path.split("/").some((part) => !part.trim() || part === "." || part === "..")) {
    throw new ConnectorConfigError("folderPath contains an invalid segment");
  }
  return path;
}

function extensions(raw: unknown): Extension[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > FORMATS.length) {
    throw new ConnectorConfigError("extensions must list one or more supported formats");
  }
  const formats = new Set<Extension>();
  for (const value of raw) {
    const format = typeof value === "string" ? extension(value) : undefined;
    if (!format || formats.has(format)) throw new ConnectorConfigError("extensions must be unique .txt, .md, or .docx values");
    formats.add(format);
  }
  return [...formats];
}

function validateConfig(raw: unknown): Config {
  if (!isRecord(raw) || Object.keys(raw).some((key) => !CONFIG_KEYS.has(key))) {
    throw new ConnectorConfigError("Invalid SharePoint configuration keys");
  }
  const hasSite = Object.hasOwn(raw, "siteId");
  const hasDrive = Object.hasOwn(raw, "driveId");
  if (hasSite === hasDrive) throw new ConnectorConfigError("Set exactly one of siteId or driveId");
  const common = {
    folderPath: Object.hasOwn(raw, "folderPath") ? folderPath(raw.folderPath) : "",
    extensions: Object.hasOwn(raw, "extensions") ? extensions(raw.extensions) : [...FORMATS],
  };
  if (hasSite && typeof raw.siteId === "string" && SITE_ID.test(raw.siteId)) return { siteId: raw.siteId, ...common };
  if (hasDrive && typeof raw.driveId === "string" && OPAQUE_ID.test(raw.driveId)) return { driveId: raw.driveId, ...common };
  throw new ConnectorConfigError("Invalid SharePoint siteId or driveId");
}

function driveUrl(config: Config): string {
  return config.siteId
    ? GRAPH + "/v1.0/sites/" + config.siteId + "/drive"
    : GRAPH + "/v1.0/drives/" + config.driveId;
}

function folderUrl(config: Config): string {
  const root = driveUrl(config) + "/root";
  return config.folderPath ? root + ":/" + config.folderPath.split("/").map(encodeURIComponent).join("/") : root;
}

async function getFolderId(config: Config, ctx: ConnectorContext): Promise<string> {
  const url = new URL(folderUrl(config));
  url.searchParams.set("$select", "id,folder");
  const item = await getJson(url, ctx);
  if (!isRecord(item.folder)) throw new ConnectorError("not_found", "SharePoint folder was not found");
  if (typeof item.id !== "string" || !OPAQUE_ID.test(item.id)) throw invalidResponse();
  return item.id;
}

interface Cursor {
  scope: string;
  href: string;
  offset: number;
  since: number | null;
  folderId: string | null;
}

function scopeFor(config: Config): string {
  return createHash("sha256")
    .update(JSON.stringify([driveUrl(config), config.folderPath, [...config.extensions].sort()]))
    .digest("hex");
}

function pagingUrl(value: unknown, incremental: boolean): URL {
  if (typeof value !== "string" || value.length > 16_384) throw invalidResponse();
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const route = incremental ? DELTA_ROUTE : CHILDREN_ROUTE;
  if (!url || url.origin !== GRAPH || url.username || url.password || url.hash || !route.test(url.pathname)) {
    throw invalidResponse();
  }
  return url;
}

function resume(value: string, scope: string, since: number | null): Cursor {
  try {
    if (value.length > MAX_CURSOR_LENGTH || !/^[\w-]+$/.test(value)) throw invalidResponse();
    const cursor: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!isRecord(cursor) || cursor.scope !== scope ||
        typeof cursor.offset !== "number" || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0 ||
        (cursor.since !== null && (typeof cursor.since !== "number" || !Number.isFinite(cursor.since))) ||
        (since !== null && cursor.since !== since)) {
      throw invalidResponse();
    }
    const { folderId } = cursor;
    if ((folderId !== null && (typeof folderId !== "string" || !OPAQUE_ID.test(folderId))) ||
        (cursor.since === null) !== (folderId === null)) throw invalidResponse();
    return {
      scope,
      href: pagingUrl(cursor.href, cursor.since !== null).href,
      offset: cursor.offset,
      since: cursor.since,
      folderId,
    };
  } catch {
    throw new ConnectorError("invalid_response", "Invalid SharePoint cursor");
  }
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

async function start(config: Config, ctx: ConnectorContext, limit: number, since: number | null): Promise<Cursor> {
  let url: URL;
  let folderId: string | null = null;
  if (since === null) {
    if (config.siteId) {
      url = new URL(folderUrl(config) + (config.folderPath ? ":/children" : "/children"));
    } else {
      const item = config.folderPath ? "/items/" + await getFolderId(config, ctx) : "/root";
      url = new URL(driveUrl(config) + item + "/children");
    }
  } else {
    folderId = await getFolderId(config, ctx);
    url = new URL(driveUrl(config) + "/root/delta");
    url.searchParams.set("token", new Date(since).toISOString());
  }
  url.searchParams.set("$select", ITEM_FIELDS);
  url.searchParams.set("$top", String(limit));
  return { scope: scopeFor(config), href: url.href, offset: 0, since, folderId };
}

function documentUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
}

async function mapDocument(
  raw: unknown, config: Config, cursor: Cursor, ctx: ConnectorContext,
): Promise<ConnectorDocument | undefined> {
  if (!isRecord(raw)) throw invalidResponse();
  if (raw.deleted || !isRecord(raw.file)) return undefined;
  if (cursor.folderId !== null &&
      (!isRecord(raw.parentReference) || raw.parentReference.id !== cursor.folderId)) return undefined;
  if (typeof raw.name !== "string" || !raw.name) throw invalidResponse();
  const format = extension(raw.name.slice(raw.name.lastIndexOf(".")));
  if (!format || !config.extensions.includes(format)) return undefined;
  const updatedAt = raw.lastModifiedDateTime;
  if (typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) throw invalidResponse();
  if (cursor.since !== null && Date.parse(updatedAt) < cursor.since) return undefined;
  if (typeof raw.id !== "string" || !OPAQUE_ID.test(raw.id)) throw invalidResponse();

  const bytes = await download(new URL(driveUrl(config) + "/items/" + raw.id + "/content"), ctx);
  const text = format === ".docx" ? docxText(bytes) : new TextDecoder().decode(bytes);
  const url = documentUrl(raw.webUrl);
  return {
    externalId: raw.id, title: raw.name, ...(url ? { url } : {}), text,
    mimeType: format === ".md" ? "text/markdown" : "text/plain",
    updatedAt, contentHash: createHash("sha256").update(text).digest("hex"),
  };
}

const sharepoint: Connector<"documents", Config> = {
  id: "sharepoint",
  kind: "documents",
  displayName: "Microsoft SharePoint",
  validateConfig,
  async check(config, ctx) {
    await getFolderId(config, ctx);
  },
  async list(config, ctx, options: ListOptions = {}) {
    checkAbort(ctx.signal);
    const since = options.since?.getTime() ?? null;
    if (since !== null && !Number.isFinite(since)) {
      throw new ConnectorError("invalid_response", "Invalid SharePoint since date");
    }
    const limit = options.limit !== undefined && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(MAX_LIMIT, Math.floor(options.limit)))
      : DEFAULT_LIMIT;
    const cursor = options.cursor == null
      ? await start(config, ctx, limit, since)
      : resume(options.cursor, scopeFor(config), since);
    const url = new URL(cursor.href);
    const page = await getJson(url, ctx);
    if (!Array.isArray(page.value) || cursor.offset > page.value.length) throw invalidResponse();
    const next = page["@odata.nextLink"];
    const nextUrl = next == null ? null : pagingUrl(next, cursor.since !== null);
    if (nextUrl?.href === url.href) throw invalidResponse();

    const items: ConnectorDocument[] = [];
    let offset = cursor.offset;
    for (; offset < page.value.length && items.length < limit; offset += 1) {
      checkAbort(ctx.signal);
      const item = await mapDocument(page.value[offset], config, cursor, ctx);
      if (item) items.push(item);
    }
    checkAbort(ctx.signal);
    const nextCursor = offset < page.value.length
      ? encodeCursor({ ...cursor, offset })
      : nextUrl && encodeCursor({ ...cursor, href: nextUrl.href, offset: 0 });
    return { items, nextCursor };
  },
};

export default sharepoint;
