import { setTimeout } from "node:timers/promises";
import { ConnectorError, type ConnectorContext } from "../types.js";

const MAX_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 30_000;

function aborted(): ConnectorError {
  return new ConnectorError("aborted", "Freshdesk request was aborted");
}

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw aborted();
}

function retryAfterMs(value: string | null, ctx: ConnectorContext): number | undefined {
  const delay = value?.trim();
  if (!delay) return undefined;
  if (/^\d+$/.test(delay)) return Number(delay) * 1000;
  const deadline = Date.parse(delay);
  if (Number.isFinite(deadline)) return Math.max(0, deadline - (ctx.now?.() ?? new Date()).getTime());
  return undefined;
}

async function wait(ms: number, { sleep, signal }: ConnectorContext): Promise<void> {
  checkAbort(signal);
  if (!sleep) {
    await setTimeout(ms, undefined, { signal });
    return;
  }
  if (!signal) {
    await sleep(ms);
    return;
  }
  let onAbort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([cancelled, Promise.resolve().then(() => sleep(ms))]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function getTickets(url: URL, ctx: ConnectorContext): Promise<{ records: unknown[]; link: string | null }> {
  const { signal } = ctx;
  checkAbort(signal);
  const authorization = `Basic ${Buffer.from(`${ctx.credentials.token}:X`, "utf8").toString("base64")}`;

  for (let attempt = 1; ; attempt++) {
    checkAbort(signal);
    let response: Response;
    try {
      response = await ctx.fetch(url, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: authorization },
        redirect: "error",
        signal,
      });
    } catch {
      checkAbort(signal);
      throw new ConnectorError("upstream_error", "Freshdesk request failed");
    }
    checkAbort(signal);

    if (response.ok) {
      let records: unknown;
      try {
        records = await response.json();
      } catch {
        checkAbort(signal);
        throw new ConnectorError("invalid_response", "Freshdesk returned invalid JSON");
      }
      checkAbort(signal);
      if (!Array.isArray(records)) {
        throw new ConnectorError("invalid_response", "Freshdesk returned an invalid ticket list");
      }
      return { records, link: response.headers.get("link") };
    }

    void response.body?.cancel().catch(() => {});
    const { status } = response;
    if (status === 401 || status === 403) {
      throw new ConnectorError("auth_failed", "Freshdesk denied ticket access");
    }
    if (status === 404) throw new ConnectorError("not_found", "Freshdesk ticket endpoint was not found");
    if (status !== 429 && (status < 500 || status > 599)) {
      throw new ConnectorError("upstream_error", "Freshdesk rejected the ticket request");
    }

    const delay = retryAfterMs(response.headers.get("retry-after"), ctx);
    const rateLimited = status === 429;
    const error = new ConnectorError(
      rateLimited ? "rate_limited" : "upstream_error",
      rateLimited ? "Freshdesk rate limit reached" : "Freshdesk server request failed",
      delay,
    );
    if (attempt === MAX_ATTEMPTS || (delay !== undefined && delay > MAX_RETRY_DELAY_MS)) throw error;
    try {
      await wait(delay ?? 250 * 2 ** (attempt - 1), ctx);
    } catch {
      checkAbort(signal);
      throw error;
    }
  }
}
