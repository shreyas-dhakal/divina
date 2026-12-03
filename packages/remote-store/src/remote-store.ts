import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PROMISES_PATH, LocalStore, type PromiseStore } from "@divina/core";
import { validatePromiseRecord, type PromiseRecord } from "@divina/spec";

export type UnavailablePolicy = "snapshot" | "fail";

export interface RemoteStoreOptions {
  url: string;
  org: string;
  project: string;
  token: string;
  onUnavailable?: UnavailablePolicy;
  cacheDir?: string;
  snapshotPath?: string;
  timeoutMs?: number;
}

type Metadata = Readonly<Record<string, unknown>>;
type LoadedPromise = { record: PromiseRecord; meta?: Metadata };
type CacheEntry<T> = { value: T; etag: string | null };
type RemoteResponse =
  | { kind: "found"; body: unknown; etag: string | null }
  | { kind: "missing" | "unchanged" };

const RECORD_FIELDS = new Set(["id", "promise", "source", "severity", "owner", "enforce", "value", "scope", "anchors"]);
const ANCHOR_FIELDS = new Set(["files", "symbols", "keys", "literals", "ignore", "confirmed"]);
const HTTP_MESSAGES: Readonly<Record<number, string>> = {
  401: "token missing, invalid or expired",
  403: "token lacks access to these promises",
  404: "project or promises endpoint was not found",
  429: "rate limit exceeded",
};

class UnavailableError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodePromise(raw: unknown): LoadedPromise {
  if (!isObject(raw)) throw new Error("Invalid Divina promise: expected an object");
  const fields = Object.fromEntries(Object.entries(raw).filter(([key]) => RECORD_FIELDS.has(key)));
  if (isObject(fields.anchors)) {
    fields.anchors = Object.fromEntries(Object.entries(fields.anchors).filter(([key]) => ANCHOR_FIELDS.has(key)));
  }
  return { record: validatePromiseRecord(fields, "Divina promise"), meta: isObject(raw.meta) ? raw.meta : undefined };
}

function decodePage(body: unknown): { items: LoadedPromise[]; nextCursor: string | null } {
  if (!isObject(body) || !Array.isArray(body.items) ||
      (body.nextCursor !== null && (typeof body.nextCursor !== "string" || body.nextCursor === ""))) {
    throw new Error("Invalid Divina promises page");
  }
  return { items: body.items.map(decodePromise), nextCursor: body.nextCursor };
}

function compareIds(a: PromiseRecord, b: PromiseRecord): number {
  return a.id < b.id ? -1 : Number(a.id > b.id);
}

export class RemoteStore implements PromiseStore {
  private readonly collectionUrl: URL;
  private readonly snapshot: LocalStore;
  private readonly cacheDir: string;
  private readonly cachePath: string;
  private readonly timeoutMs: number;
  private readonly token: string;
  private readonly onUnavailable: UnavailablePolicy;
  private collection?: CacheEntry<LoadedPromise[]>;
  private pendingList?: Promise<LoadedPromise[]>;
  private readonly items = new Map<string, CacheEntry<LoadedPromise>>();
  private readonly metadata = new Map<string, Metadata>();
  private fallbackNotice?: string;

  constructor(options: RemoteStoreOptions) {
    const base = new URL(options.url);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
    if (base.protocol !== "https:" && !(loopback && base.protocol === "http:")) {
      throw new Error("Divina remote URL must use HTTPS");
    }
    if (base.username || base.password || base.search || base.hash) {
      throw new Error("Divina remote URL cannot contain credentials, a query or a fragment");
    }
    for (const slug of [options.org, options.project]) {
      if (!slug.trim() || slug === "." || slug === "..") throw new Error("Divina org and project must be valid slugs");
    }
    if (!options.token.trim()) throw new Error("Divina bearer token is required");
    const org = encodeURIComponent(options.org);
    const project = encodeURIComponent(options.project);
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/v1/orgs/${org}/projects/${project}/promises`;
    this.collectionUrl = base;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.onUnavailable = options.onUnavailable ?? "snapshot";
    this.snapshot = new LocalStore(options.snapshotPath ?? DEFAULT_PROMISES_PATH);
    this.cacheDir = options.cacheDir ?? join(homedir(), ".cache", "divina");
    const cacheKey = createHash("sha256").update(JSON.stringify([base.href, this.token])).digest("hex");
    this.cachePath = join(this.cacheDir, `${cacheKey}.json`);
  }

  async list(): Promise<PromiseRecord[]> {
    this.pendingList ??= this.loadListWithSnapshot().finally(() => {
      this.pendingList = undefined;
    });
    this.fallbackNotice = undefined;
    return (await this.pendingList).map(({ record }) => structuredClone(record));
  }

  async get(id: string): Promise<PromiseRecord | undefined> {
    if (id === "" || id === "." || id === "..") return undefined;
    const url = new URL(`${this.collectionUrl.href}/${encodeURIComponent(id)}`);
    this.fallbackNotice = undefined;
    const cached = this.items.get(id);
    let item: LoadedPromise | undefined;
    try {
      const response = await this.request(url, cached?.etag, true);
      if (response.kind === "unchanged") item = cached?.value;
      if (response.kind === "found") {
        item = decodePromise(response.body);
        if (item.record.id !== id) throw new Error("Divina returned a different promise ID");
        this.items.set(id, { value: item, etag: response.etag });
      }
      if (response.kind === "missing") this.items.delete(id);
    } catch (error) {
      item = (await this.offlineSnapshot(error)).find(({ record }) => record.id === id);
    }
    if (item?.meta) this.metadata.set(id, item.meta);
    else this.metadata.delete(id);
    return structuredClone(item?.record);
  }

  /** Set when the most recent read used an offline snapshot because the server was unreachable. */
  get fellBack(): string | undefined {
    return this.fallbackNotice;
  }

  /** Metadata from the most recent read that included this promise. */
  meta(id: string): Metadata | undefined {
    return structuredClone(this.metadata.get(id));
  }

  private async loadList(): Promise<LoadedPromise[]> {
    const cached = this.collection;
    const url = new URL(this.collectionUrl);
    let response = await this.request(url, cached?.etag);
    if (response.kind === "unchanged" && cached) return cached.value;
    if (response.kind !== "found") throw new Error("Divina returned an unexpected promises response");

    const etag = response.etag;
    const cursors = new Set<string>();
    const items: LoadedPromise[] = [];
    let previousId: string | undefined;
    while (true) {
      const page = decodePage(response.body);
      for (const item of page.items) {
        const { id } = item.record;
        if (previousId !== undefined && id <= previousId) {
          throw new Error("Divina returned duplicate or out-of-order promise IDs");
        }
        items.push(item);
        previousId = id;
      }
      if (page.nextCursor === null) break;
      if (cursors.has(page.nextCursor)) throw new Error("Divina repeated a pagination cursor");
      cursors.add(page.nextCursor);
      url.searchParams.set("cursor", page.nextCursor);
      response = await this.request(url);
      if (response.kind !== "found" || response.etag !== etag) {
        throw new Error("Divina promises changed during pagination; retry the read");
      }
    }
    this.collection = { value: items, etag };
    await this.writeSnapshot(items, etag);
    return items;
  }

  private async request(url: URL, etag?: string | null, item = false): Promise<RemoteResponse> {
    const headers = new Headers({ Accept: "application/json", Authorization: `Bearer ${this.token}` });
    if (etag) headers.set("If-None-Match", etag);
    const signal = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await fetch(url, { headers, signal, redirect: "manual" });
    } catch (error) {
      throw this.unavailable(signal, error);
    }
    const format = response.headers.get("X-Divina-Format");
    if ((response.ok || response.status === 304) && format !== null && format !== "0") {
      if (response.body) await response.body.cancel();
      throw new Error(`Unsupported Divina promise format ${format}; expected 0`);
    }
    if (response.status === 304 && etag) return { kind: "unchanged" };
    if (!response.ok) {
      if (response.body) await response.body.cancel();
      if (item && response.status === 404) return { kind: "missing" };
      const detail = HTTP_MESSAGES[response.status] ?? (response.status >= 500 ? "server error" : response.statusText);
      throw new Error(`Divina request failed (HTTP ${response.status}): ${detail}`);
    }
    try {
      return { kind: "found", body: await response.json(), etag: response.headers.get("ETag") };
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("Divina returned invalid JSON", { cause: error });
      throw this.unavailable(signal, error);
    }
  }

  private unavailable(signal: AbortSignal, cause: unknown): UnavailableError {
    const message = signal.aborted ? `request timed out after ${this.timeoutMs} ms` : "network request failed";
    return new UnavailableError(`Divina ${message} (${this.collectionUrl.origin})`, { cause });
  }

  private async loadListWithSnapshot(): Promise<LoadedPromise[]> {
    let items: LoadedPromise[];
    try {
      items = await this.loadList();
    } catch (error) {
      items = await this.offlineSnapshot(error);
    }
    this.metadata.clear();
    for (const { record, meta } of items) {
      if (meta) this.metadata.set(record.id, meta);
    }
    return items;
  }

  private async offlineSnapshot(error: unknown): Promise<LoadedPromise[]> {
    if (!(error instanceof UnavailableError) || this.onUnavailable === "fail") throw error;
    let items: LoadedPromise[];
    try {
      const cached = JSON.parse(await readFile(this.cachePath, "utf8"));
      const page = decodePage(cached);
      if (page.nextCursor !== null || page.items.some(({ record }, index) => {
        const previous = page.items[index - 1];
        return previous !== undefined && compareIds(previous.record, record) >= 0;
      })) throw new Error("Invalid Divina collection snapshot");
      items = page.items;
    } catch (cacheError) {
      try {
        items = (await this.snapshot.list()).sort(compareIds).map((record) => ({ record }));
      } catch (fileError) {
        throw new Error(`${error.message}; no usable offline snapshot`, {
          cause: new AggregateError([error, cacheError, fileError]),
        });
      }
    }
    this.fallbackNotice = `${error.message}; using an offline snapshot`;
    console.warn(this.fallbackNotice);
    return items;
  }

  private async writeSnapshot(items: LoadedPromise[], etag: string | null): Promise<void> {
    const temporaryPath = `${this.cachePath}.${randomUUID()}.tmp`;
    try {
      await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
      const body = { etag, nextCursor: null, items: items.map(({ record, meta }) => ({ ...record, meta })) };
      await writeFile(temporaryPath, JSON.stringify(body), { mode: 0o600, flag: "wx" });
      await rename(temporaryPath, this.cachePath);
    } catch {
      await rm(temporaryPath, { force: true }).catch(() => {});
      console.warn(`Divina could not save the offline snapshot in ${this.cacheDir}`);
    }
  }
}
