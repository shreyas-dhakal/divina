import { ConnectorError, type ConnectorContext } from "../types.js";

export const NOTION_HOST = "https://api.notion.com";
export const NOTION_VERSION = "2022-06-28";

const MAX_ATTEMPTS = 4;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 8000;
/** A Retry-After longer than this is surfaced to the caller instead of blocking the worker. */
const MAX_RETRY_AFTER_MS = 30_000;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ConnectorError("aborted", "Request aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ConnectorError("aborted", "Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfter(value: string | null, now: Date): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(value);
  if (Number.isFinite(at)) return Math.max(0, at - now.getTime());
  return undefined;
}

function throwIfAborted(ctx: ConnectorContext): void {
  if (ctx.signal?.aborted) throw new ConnectorError("aborted", "Request aborted");
}

/**
 * One Notion API call with bounded retry. Error messages never include the credential, headers or response bodies.
 * `path` must start with "/v1/" and is joined to the fixed official host.
 */
export async function notionRequest(
  ctx: ConnectorContext,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const sleep = ctx.sleep ?? ((ms: number) => defaultSleep(ms, ctx.signal));
  const now = ctx.now ?? (() => new Date());

  for (let attempt = 1; ; attempt++) {
    throwIfAborted(ctx);
    let res: Response;
    try {
      res = await ctx.fetch(`${NOTION_HOST}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${ctx.credentials.token}`,
          "Notion-Version": NOTION_VERSION,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctx.signal,
        redirect: "error",
      });
    } catch (err) {
      if (ctx.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw new ConnectorError("aborted", "Request aborted");
      }
      if (attempt < MAX_ATTEMPTS) {
        await sleep(Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempt - 1)));
        continue;
      }
      throw new ConnectorError("upstream_error", "Network error calling Notion");
    }

    if (res.ok) {
      try {
        return await res.json();
      } catch {
        throw new ConnectorError("invalid_response", "Notion returned a non-JSON response");
      }
    }

    const status = res.status;
    if (status === 401 || status === 403) {
      throw new ConnectorError("auth_failed", `Notion rejected the credentials (HTTP ${status})`);
    }
    if (status === 404) throw new ConnectorError("not_found", "Notion resource not found or not shared with the integration");

    if (status === 429 || status >= 500) {
      const retryAfter = parseRetryAfter(res.headers.get("retry-after"), now());
      const code = status === 429 ? "rate_limited" : "upstream_error";
      if (retryAfter !== undefined && retryAfter > MAX_RETRY_AFTER_MS) {
        throw new ConnectorError(code, `Notion HTTP ${status}; retry after ${retryAfter}ms`, retryAfter);
      }
      if (attempt >= MAX_ATTEMPTS) {
        throw new ConnectorError(code, `Notion HTTP ${status} after ${attempt} attempts`, retryAfter);
      }
      const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempt - 1));
      await sleep(retryAfter ?? backoff);
      continue;
    }

    throw new ConnectorError("upstream_error", `Notion HTTP ${status}`);
  }
}
