import { setTimeout } from "node:timers/promises";
import { ConnectorError, type ConnectorContext } from "../types.js";

const MAX_ATTEMPTS = 4;
const MAX_RETRY_DELAY_MS = 10_000;

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ConnectorError("aborted", "Intercom request aborted");
}

function retryAfterMs(response: Response, ctx: ConnectorContext): number | undefined {
  const value = response.headers.get("Retry-After")?.trim();
  const now = () => (ctx.now?.() ?? new Date()).getTime();
  if (value) {
    const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now();
    if (Number.isFinite(delay)) return Math.max(0, delay);
  }
  const reset = response.headers.get("X-RateLimit-Reset")?.trim();
  if (response.status === 429 && reset && /^\d+$/.test(reset)) {
    const delay = Number(reset) * 1000 - now();
    if (Number.isFinite(delay)) return Math.max(0, delay);
  }
}

async function wait(ms: number, ctx: ConnectorContext): Promise<void> {
  const { signal, sleep } = ctx;
  checkAbort(signal);
  try {
    if (!sleep) {
      await setTimeout(ms, undefined, { signal });
    } else if (!signal) {
      await sleep(ms);
    } else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(new ConnectorError("aborted", "Intercom request aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve().then(() => sleep(ms)).then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", onAbort));
      });
    }
  } catch {
    checkAbort(signal);
    throw new ConnectorError("upstream_error", "Intercom retry delay failed");
  }
  checkAbort(signal);
}

export async function requestJson(
  ctx: ConnectorContext,
  origin: string,
  path: string,
  body?: object,
): Promise<unknown> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${ctx.credentials.token}`,
    Accept: "application/json",
    "Intercom-Version": "2.18",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  for (let attempt = 0; ; attempt++) {
    checkAbort(ctx.signal);
    let response: Response;
    try {
      response = await ctx.fetch(origin + path, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: ctx.signal,
      });
    } catch {
      checkAbort(ctx.signal);
      throw new ConnectorError("upstream_error", "Intercom request failed");
    }
    checkAbort(ctx.signal);

    if (response.ok) {
      try {
        const result: unknown = await response.json();
        checkAbort(ctx.signal);
        return result;
      } catch {
        checkAbort(ctx.signal);
        throw new ConnectorError("invalid_response", "Intercom returned invalid JSON");
      }
    }

    // Discard upstream error bodies without surfacing their contents.
    void response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      throw new ConnectorError("auth_failed", "Intercom denied access");
    }
    if (response.status === 404) {
      throw new ConnectorError("not_found", "Intercom resource not found");
    }
    const rateLimited = response.status === 429;
    if (!rateLimited && (response.status < 500 || response.status >= 600)) {
      throw new ConnectorError("upstream_error", "Intercom returned an unexpected HTTP status");
    }

    const retryAfter = retryAfterMs(response, ctx);
    const delay = Math.max(retryAfter ?? 0, 250 * 2 ** attempt);
    if (attempt + 1 === MAX_ATTEMPTS || delay > MAX_RETRY_DELAY_MS) {
      throw new ConnectorError(
        rateLimited ? "rate_limited" : "upstream_error",
        rateLimited ? "Intercom rate limit reached" : "Intercom service unavailable",
        retryAfter,
      );
    }
    await wait(delay, ctx);
  }
}
