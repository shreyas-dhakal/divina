import { setTimeout as delay } from "node:timers/promises";
import { ConnectorError, type ConnectorContext } from "../types.js";

export const GRAPH = "https://graph.microsoft.com";
export const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_RETRY_DELAY_MS = 30_000;
const ATTEMPTS = 3;

export function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ConnectorError("aborted", "SharePoint request aborted");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function invalidResponse(): ConnectorError {
  return new ConnectorError("invalid_response", "SharePoint returned an invalid response");
}

function retryAfter(value: string | null, ctx: ConnectorContext): number | undefined {
  if (!value) return undefined;
  const cleaned = value.trim();
  const milliseconds = /^\d+$/.test(cleaned)
    ? Number(cleaned) * 1000
    : Date.parse(cleaned) - (ctx.now?.() ?? new Date()).getTime();
  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : undefined;
}

async function pause(ms: number, ctx: ConnectorContext): Promise<void> {
  const { signal, sleep } = ctx;
  checkAbort(signal);
  try {
    if (!sleep) {
      await delay(ms, undefined, { signal });
    } else if (!signal) {
      await sleep(ms);
    } else {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new ConnectorError("aborted", "SharePoint request aborted"));
        signal.addEventListener("abort", abort, { once: true });
        void Promise.resolve().then(() => {
          checkAbort(signal);
          return sleep(ms);
        }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      });
    }
  } catch {
    checkAbort(signal);
    throw new ConnectorError("upstream_error", "SharePoint retry wait failed");
  }
  checkAbort(signal);
}

async function request(url: URL, ctx: ConnectorContext): Promise<Response> {
  const { signal } = ctx;
  if (url.origin !== GRAPH || url.username || url.password) throw invalidResponse();
  for (let attempt = 1; ; attempt += 1) {
    checkAbort(signal);
    let response: Response;
    try {
      response = await ctx.fetch(url.href, {
        method: "GET",
        headers: { Authorization: 'Bearer ' + ctx.credentials.token },
        redirect: "manual",
        signal,
      });
    } catch {
      checkAbort(signal);
      throw new ConnectorError("upstream_error", "SharePoint request failed");
    }
    if (response.ok && !signal?.aborted) return response;

    // Release failed or cancelled response streams without reading upstream error text.
    void response.body?.cancel().catch(() => {});
    checkAbort(signal);
    const { status } = response;
    if (status === 401 || status === 403) {
      throw new ConnectorError("auth_failed", "SharePoint authorization failed");
    }
    if (status === 404) throw new ConnectorError("not_found", "SharePoint resource was not found");
    if (status >= 300 && status < 400) {
      throw new ConnectorError("upstream_error", "SharePoint redirected the request. Configure direct Microsoft Graph downloads.");
    }
    if (status !== 429 && (status < 500 || status >= 600)) {
      throw new ConnectorError("upstream_error", "SharePoint rejected the request");
    }
    const after = retryAfter(response.headers.get("Retry-After"), ctx);
    if (attempt >= ATTEMPTS || (after !== undefined && after > MAX_RETRY_DELAY_MS)) {
      throw status === 429
        ? new ConnectorError("rate_limited", "SharePoint rate limit exceeded", after)
        : new ConnectorError("upstream_error", "SharePoint service unavailable", after);
    }
    await pause(after ?? 250 * 2 ** (attempt - 1), ctx);
  }
}

async function readBody(url: URL, ctx: ConnectorContext, maximum: number): Promise<Buffer> {
  const response = await request(url, ctx);
  const tooLarge = () => new ConnectorError("invalid_response", "SharePoint response exceeds the size limit");
  if (Number(response.headers.get("content-length")) > maximum) {
    void response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  ctx.signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      checkAbort(ctx.signal);
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch {
        checkAbort(ctx.signal);
        throw new ConnectorError("upstream_error", "SharePoint response could not be read");
      }
      checkAbort(ctx.signal);
      if (read.done) return Buffer.concat(chunks, length);
      length += read.value.byteLength;
      if (length > maximum) throw tooLarge();
      chunks.push(read.value);
    }
  } finally {
    ctx.signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export function download(url: URL, ctx: ConnectorContext): Promise<Buffer> {
  return readBody(url, ctx, MAX_DOWNLOAD_BYTES);
}

export async function getJson(url: URL, ctx: ConnectorContext): Promise<Record<string, unknown>> {
  const bytes = await readBody(url, ctx, MAX_JSON_BYTES);
  let payload: unknown;
  try {
    payload = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw invalidResponse();
  }
  if (!isRecord(payload)) throw invalidResponse();
  return payload;
}
