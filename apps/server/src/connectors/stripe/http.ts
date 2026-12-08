import { setTimeout as delay } from "node:timers/promises";
import { ConnectorError, type ConnectorContext } from "../types.js";

const MAX_RETRIES = 3;
const MAX_DELAY_MS = 10_000;

function aborted() {
  return new ConnectorError("aborted", "Stripe request was aborted");
}

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw aborted();
}

function retryAfterMs(header: string | null, now?: ConnectorContext["now"]): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) return Math.min(Number(header) * 1000, Number.MAX_SAFE_INTEGER);
  const timestamp = Date.parse(header);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - (now?.().getTime() ?? Date.now()));
}

async function backoff(ms: number, { signal, sleep }: ConnectorContext): Promise<void> {
  checkAbort(signal);
  if (!sleep) {
    await delay(ms, undefined, { signal });
    return;
  }
  if (!signal) {
    await sleep(ms);
    return;
  }

  let onAbort: () => void = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([interrupted, Promise.resolve().then(() => {
      checkAbort(signal);
      return sleep(ms);
    })]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function getCustomers(ctx: ConnectorContext, params: URLSearchParams): Promise<unknown> {
  const url = new URL("https://api.stripe.com/v1/customers");
  url.search = params.toString();
  const request: RequestInit = {
    method: "GET",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${ctx.credentials.token}`,
      "Stripe-Version": "2024-06-20",
    },
    signal: ctx.signal,
  };

  for (let attempt = 0; ; attempt++) {
    checkAbort(ctx.signal);
    let response: Response;
    try {
      response = await ctx.fetch(url, request);
    } catch {
      checkAbort(ctx.signal);
      throw new ConnectorError("upstream_error", "Stripe request failed");
    }
    checkAbort(ctx.signal);

    if (response.ok) {
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        checkAbort(ctx.signal);
        throw new ConnectorError("invalid_response", "Stripe returned invalid JSON");
      }
      checkAbort(ctx.signal);
      return body;
    }

    void response.body?.cancel().catch(() => {});
    const { status } = response;
    if (status === 401 || status === 403) {
      throw new ConnectorError("auth_failed", "Stripe rejected the API key or its permissions");
    }
    if (status !== 429 && (status < 500 || status > 599)) {
      throw new ConnectorError("upstream_error", `Stripe customer request returned HTTP ${status}`);
    }

    const retryAfter = retryAfterMs(response.headers.get("Retry-After"), ctx.now);
    const wait = Math.max(250 * 2 ** attempt, retryAfter ?? 0);
    if (attempt >= MAX_RETRIES || wait > MAX_DELAY_MS) {
      throw new ConnectorError(status === 429 ? "rate_limited" : "upstream_error",
        `Stripe customer request returned HTTP ${status}`, retryAfter);
    }
    try {
      await backoff(wait, ctx);
    } catch {
      checkAbort(ctx.signal);
      throw new ConnectorError("upstream_error", "Stripe retry delay failed");
    }
  }
}
