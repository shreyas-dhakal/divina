import { setTimeout as delay } from "node:timers/promises";
import { ConnectorError, type ConnectorContext } from "../types.js";

const maxAttempts = 3;
const maxRetryDelayMs = 30_000;

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ConnectorError("aborted", "Salesforce request was aborted");
}

async function waitForRetry(ctx: ConnectorContext, ms: number): Promise<void> {
  const { signal, sleep } = ctx;
  throwIfAborted(signal);
  let onAbort: (() => void) | undefined;
  try {
    if (sleep && signal) {
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new ConnectorError("aborted", "Salesforce request was aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      await Promise.race([aborted, sleep(ms)]);
    } else if (sleep) {
      await sleep(ms);
    } else {
      await delay(ms, undefined, { signal });
    }
  } catch {
    throwIfAborted(signal);
    throw new ConnectorError("upstream_error", "Salesforce retry wait failed");
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function retryAfterMs(header: string | null, now: () => Date): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    return Math.min(Number(header) * 1000, Number.MAX_SAFE_INTEGER);
  }
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now().getTime()) : undefined;
}

export async function getJson(url: URL, ctx: ConnectorContext, batchSize?: number): Promise<unknown> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    throwIfAborted(ctx.signal);
    let response: Response;
    try {
      const headers = new Headers({
        Accept: "application/json",
        Authorization: `Bearer ${ctx.credentials.token}`,
      });
      if (batchSize !== undefined) headers.set("Sforce-Query-Options", `batchSize=${batchSize}`);
      response = await ctx.fetch(url, { method: "GET", headers, redirect: "error", signal: ctx.signal });
    } catch {
      throwIfAborted(ctx.signal);
      throw new ConnectorError("upstream_error", "Salesforce request failed");
    }
    throwIfAborted(ctx.signal);

    if (response.ok) {
      try {
        const json: unknown = await response.json();
        throwIfAborted(ctx.signal);
        return json;
      } catch {
        throwIfAborted(ctx.signal);
        throw new ConnectorError("invalid_response", "Salesforce returned invalid JSON");
      }
    }

    void response.body?.cancel().catch(() => {});
    const { status } = response;
    if (status === 401 || status === 403) {
      throw new ConnectorError("auth_failed", "Salesforce authorization failed");
    }
    if (status === 404) throw new ConnectorError("not_found", "Salesforce resource was not found");
    if (status !== 429 && (status < 500 || status >= 600)) {
      throw new ConnectorError("upstream_error", "Salesforce rejected the request");
    }

    const retryAfter = retryAfterMs(response.headers.get("Retry-After"), ctx.now ?? (() => new Date()));
    const wait = retryAfter ?? 250 * 2 ** attempt;
    if (attempt === maxAttempts - 1 || wait > maxRetryDelayMs) {
      if (status === 429) throw new ConnectorError("rate_limited", "Salesforce rate limit reached", retryAfter);
      throw new ConnectorError("upstream_error", "Salesforce service is unavailable", retryAfter);
    }
    await waitForRetry(ctx, wait);
  }
  throw new ConnectorError("upstream_error", "Salesforce request failed");
}
