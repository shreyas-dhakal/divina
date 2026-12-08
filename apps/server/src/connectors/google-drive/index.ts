import { createHash } from "node:crypto";
import {
  ConnectorConfigError,
  ConnectorError,
  type Connector,
  type ConnectorContext,
  type ConnectorDocument,
  type ListOptions,
  type Page
} from "../types.js";

/** Fixed official API host. Never taken from config (SSRF). */
const API_BASE = "https://www.googleapis.com/drive/v3";

const GOOGLE_DOC = "application/vnd.google-apps.document";
const GOOGLE_FOLDER = "application/vnd.google-apps.folder";
export const ALLOWED_MIME_TYPES = [GOOGLE_DOC, "text/plain", "text/markdown"] as const;
type AllowedMime = (typeof ALLOWED_MIME_TYPES)[number];

export interface GoogleDriveConfig {
  folderId: string;
  includeSubfolders: boolean;
  mimeTypes: AllowedMime[];
}

const CONFIG_KEYS = new Set(["folderId", "includeSubfolders", "mimeTypes"]);
const ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_ATTEMPTS = 4;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;
/** A Retry-After longer than this is surfaced instead of waited out. */
const MAX_RETRY_AFTER_MS = 60_000;
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_PENDING_FOLDERS = 1000;
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "sharingRateLimitExceeded"]);

function validateConfig(raw: unknown): GoogleDriveConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConnectorConfigError("google-drive config must be an object");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!CONFIG_KEYS.has(key)) throw new ConnectorConfigError(`Unknown google-drive config key: ${key.slice(0, 40)}`);
  }
  const folderId = obj.folderId;
  if (typeof folderId !== "string" || !ID_RE.test(folderId)) {
    throw new ConnectorConfigError("folderId is required and must be a Drive folder id");
  }
  let includeSubfolders = false;
  if (obj.includeSubfolders !== undefined) {
    if (typeof obj.includeSubfolders !== "boolean") throw new ConnectorConfigError("includeSubfolders must be a boolean");
    includeSubfolders = obj.includeSubfolders;
  }
  let mimeTypes: AllowedMime[] = [...ALLOWED_MIME_TYPES];
  if (obj.mimeTypes !== undefined) {
    if (!Array.isArray(obj.mimeTypes) || obj.mimeTypes.length === 0) {
      throw new ConnectorConfigError("mimeTypes must be a non-empty array");
    }
    const out: AllowedMime[] = [];
    for (const m of obj.mimeTypes) {
      if (typeof m !== "string" || !(ALLOWED_MIME_TYPES as readonly string[]).includes(m)) {
        throw new ConnectorConfigError(`Unsupported mimeType. Allowed: ${ALLOWED_MIME_TYPES.join(", ")}`);
      }
      if (!out.includes(m as AllowedMime)) out.push(m as AllowedMime);
    }
    mimeTypes = out;
  }
  return { folderId, includeSubfolders, mimeTypes };
}

// ---------- HTTP ----------

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ConnectorError("aborted", "Request aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new ConnectorError("aborted", "Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfter(value: string | null, now: Date): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(value);
  if (Number.isFinite(at)) return Math.max(0, at - now.getTime());
  return undefined;
}

async function errorReason(res: Response): Promise<string | undefined> {
  try {
    const body = JSON.parse(await res.text()) as { error?: { errors?: { reason?: unknown }[]; status?: unknown } };
    const reason = body.error?.errors?.[0]?.reason;
    return typeof reason === "string" ? reason : undefined;
  } catch {
    return undefined;
  }
}

interface Fetched {
  res: Response;
  /** Reason from a 403 body, when present. */
  reason?: string;
}

/**
 * One authenticated GET with bounded retry. Returns the Response for 2xx and for statuses the caller handles
 * (404, and 403 export-size errors); throws ConnectorError otherwise.
 */
async function request(url: string, ctx: ConnectorContext, passthrough: number[] = []): Promise<Fetched> {
  const token = ctx.credentials.token;
  if (!token || /[\r\n]/.test(token)) throw new ConnectorError("auth_failed", "Google Drive credentials are missing or malformed");
  const sleep = ctx.sleep ?? ((ms: number) => defaultSleep(ms, ctx.signal));
  const now = ctx.now ?? (() => new Date());

  for (let attempt = 1; ; attempt++) {
    if (ctx.signal?.aborted) throw new ConnectorError("aborted", "Request aborted");
    let res: Response;
    try {
      res = await ctx.fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json, text/plain, */*" },
        signal: ctx.signal
      });
    } catch {
      if (ctx.signal?.aborted) throw new ConnectorError("aborted", "Request aborted");
      if (attempt >= MAX_ATTEMPTS) throw new ConnectorError("upstream_error", "Google Drive request failed");
      await sleep(backoff(attempt));
      continue;
    }

    if (res.status >= 200 && res.status < 300) return { res };
    if (res.status === 401) throw new ConnectorError("auth_failed", "Google Drive rejected the credentials (401)");

    let reason: string | undefined;
    if (res.status === 403) {
      reason = await errorReason(res);
      if (reason && passthrough.includes(403) && !RATE_LIMIT_REASONS.has(reason)) return { res, reason };
      if (!reason || !(RATE_LIMIT_REASONS.has(reason) || reason === "dailyLimitExceeded")) {
        throw new ConnectorError("auth_failed", "Google Drive denied access (403)");
      }
    }
    if (passthrough.includes(res.status)) return { res };

    const retryable = res.status === 429 || res.status >= 500 || res.status === 403;
    if (!retryable) {
      if (res.status === 404) throw new ConnectorError("not_found", "Google Drive resource not found (404)");
      throw new ConnectorError("upstream_error", `Google Drive returned HTTP ${res.status}`);
    }
    const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), now());
    const rateLimited = res.status === 429 || res.status === 403;
    const terminal = reason === "dailyLimitExceeded";
    if (terminal || attempt >= MAX_ATTEMPTS || (retryAfterMs !== undefined && retryAfterMs > MAX_RETRY_AFTER_MS)) {
      throw rateLimited
        ? new ConnectorError("rate_limited", "Google Drive rate limit exceeded", retryAfterMs)
        : new ConnectorError("upstream_error", `Google Drive returned HTTP ${res.status}`, retryAfterMs);
    }
    await sleep(retryAfterMs !== undefined ? Math.min(retryAfterMs, MAX_RETRY_AFTER_MS) : backoff(attempt));
  }
}

function backoff(attempt: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
}

async function json<T>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    throw new ConnectorError("invalid_response", "Google Drive returned a non-JSON response");
  }
}

// ---------- cursor ----------

/**
 * Traversal state. Files of `cur` are listed first (phase "files"), then, if includeSubfolders, its child folders
 * (phase "folders"), then the next pending folder is taken. Folder lists are not filtered by `since` because a
 * folder's modifiedTime does not reflect changes to nested files.
 */
interface CursorState {
  cur: string;
  phase: "files" | "folders";
  pt?: string;
  pending: string[];
}

function encodeCursor(s: CursorState): string {
  return Buffer.from(JSON.stringify(s)).toString("base64url");
}

function decodeCursor(raw: string): CursorState {
  const bad = () => new ConnectorError("invalid_response", "Invalid cursor");
  if (raw.length > 64 * 1024) throw bad();
  try {
    const s = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<CursorState>;
    if (typeof s.cur !== "string" || !ID_RE.test(s.cur)) throw bad();
    if (s.phase !== "files" && s.phase !== "folders") throw bad();
    if (s.pt !== undefined && (typeof s.pt !== "string" || s.pt.length > 4096)) throw bad();
    if (!Array.isArray(s.pending) || s.pending.length > MAX_PENDING_FOLDERS) throw bad();
    for (const p of s.pending) if (typeof p !== "string" || !ID_RE.test(p)) throw bad();
    return { cur: s.cur, phase: s.phase, pt: s.pt, pending: s.pending };
  } catch (e) {
    throw e instanceof ConnectorError ? e : bad();
  }
}

// ---------- listing ----------

interface DriveFile {
  id?: unknown;
  name?: unknown;
  mimeType?: unknown;
  modifiedTime?: unknown;
  webViewLink?: unknown;
}

interface FileList {
  nextPageToken?: string;
  files?: DriveFile[];
}

const FILE_FIELDS = "nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink)";

function listUrl(q: string, pageSize: number, pageToken?: string): string {
  const p = new URLSearchParams({
    q,
    pageSize: String(pageSize),
    fields: FILE_FIELDS,
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true"
  });
  if (pageToken) p.set("pageToken", pageToken);
  return `${API_BASE}/files?${p.toString()}`;
}

function filesQuery(folderId: string, config: GoogleDriveConfig, since?: Date): string {
  const mimes = config.mimeTypes.map((m) => `mimeType = '${m}'`).join(" or ");
  let q = `'${folderId}' in parents and trashed = false and (${mimes})`;
  if (since) q += ` and modifiedTime >= '${since.toISOString()}'`;
  return q;
}

function foldersQuery(folderId: string): string {
  return `'${folderId}' in parents and trashed = false and mimeType = '${GOOGLE_FOLDER}'`;
}

async function fetchText(file: DriveFile & { id: string }, ctx: ConnectorContext): Promise<string | null> {
  const isDoc = file.mimeType === GOOGLE_DOC;
  const id = encodeURIComponent(file.id);
  const url = isDoc
    ? `${API_BASE}/files/${id}/export?${new URLSearchParams({ mimeType: "text/plain" }).toString()}`
    : `${API_BASE}/files/${id}?${new URLSearchParams({ alt: "media", supportsAllDrives: "true" }).toString()}`;
  // 404: deleted since listing. 403 with a non-rate-limit reason (e.g. exportSizeLimitExceeded): skip the file.
  const { res } = await request(url, ctx, [403, 404]);
  if (res.status === 403 || res.status === 404) return null;
  const len = Number(res.headers.get("content-length"));
  if (Number.isFinite(len) && len > MAX_TEXT_BYTES) return null;
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) return null;
  return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}

function toDocument(file: DriveFile & { id: string }, text: string): ConnectorDocument {
  return {
    externalId: file.id,
    title: typeof file.name === "string" && file.name ? file.name : file.id,
    ...(typeof file.webViewLink === "string" && file.webViewLink.startsWith("https://") ? { url: file.webViewLink } : {}),
    text,
    mimeType: file.mimeType === "text/markdown" ? "text/markdown" : "text/plain",
    updatedAt: String(file.modifiedTime),
    contentHash: createHash("sha256").update(text).digest("hex")
  };
}

/** Move to the next pending folder (breadth first), or null when traversal is complete. */
function nextFolder(pending: string[]): CursorState | null {
  const [cur, ...rest] = pending;
  return cur === undefined ? null : { cur, phase: "files", pending: rest };
}

async function list(
  config: GoogleDriveConfig,
  ctx: ConnectorContext,
  options: ListOptions = {}
): Promise<Page<ConnectorDocument>> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  let state: CursorState | null = options.cursor
    ? decodeCursor(options.cursor)
    : { cur: config.folderId, phase: "files", pending: [] };

  // Folder-only steps yield no items; keep going until a page has items or traversal ends.
  while (state) {
    if (ctx.signal?.aborted) throw new ConnectorError("aborted", "Request aborted");
    const items: ConnectorDocument[] = [];
    if (state.phase === "files") {
      const { res } = await request(listUrl(filesQuery(state.cur, config, options.since), limit, state.pt), ctx);
      const body = await json<FileList>(res);
      if (!Array.isArray(body.files)) throw new ConnectorError("invalid_response", "Missing files array");
      for (const f of body.files) {
        if (typeof f.id !== "string" || !f.id || typeof f.modifiedTime !== "string") continue;
        if (!config.mimeTypes.includes(f.mimeType as AllowedMime)) continue;
        const file = f as DriveFile & { id: string };
        const text = await fetchText(file, ctx);
        if (text !== null) items.push(toDocument(file, text));
      }
      if (body.nextPageToken) state = { ...state, pt: body.nextPageToken };
      else if (config.includeSubfolders) state = { cur: state.cur, phase: "folders", pending: state.pending };
      else state = nextFolder(state.pending);
    } else {
      const { res } = await request(listUrl(foldersQuery(state.cur), 100, state.pt), ctx);
      const body = await json<FileList>(res);
      if (!Array.isArray(body.files)) throw new ConnectorError("invalid_response", "Missing files array");
      const pending: string[] = [...state.pending];
      for (const f of body.files) if (typeof f.id === "string" && ID_RE.test(f.id)) pending.push(f.id);
      if (pending.length > MAX_PENDING_FOLDERS) {
        throw new ConnectorError("upstream_error", "Folder tree too large to traverse");
      }
      const cur: string = state.cur;
      state = body.nextPageToken ? { cur, phase: "folders", pt: body.nextPageToken, pending } : nextFolder(pending);
    }
    if (items.length > 0 || !state) return { items, nextCursor: state ? encodeCursor(state) : null };
  }
  return { items: [], nextCursor: null };
}

async function check(config: GoogleDriveConfig, ctx: ConnectorContext): Promise<void> {
  const p = new URLSearchParams({ fields: "id,mimeType", supportsAllDrives: "true" });
  const { res } = await request(`${API_BASE}/files/${encodeURIComponent(config.folderId)}?${p.toString()}`, ctx);
  const body = await json<{ mimeType?: unknown }>(res);
  if (body.mimeType !== GOOGLE_FOLDER) {
    throw new ConnectorError("invalid_response", "folderId does not refer to a Drive folder");
  }
}

const googleDrive: Connector<"documents", GoogleDriveConfig> = {
  id: "google-drive",
  kind: "documents",
  displayName: "Google Drive",
  validateConfig,
  check,
  list
};

export default googleDrive;
