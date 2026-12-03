import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { bearerHeaders, hostedFetch } from "./http.js";

export interface WriteOptions {
  /** Reuse across calls only when replaying the same logical operation. */
  idempotencyKey?: string;
}

export class HostedError extends Error {
  constructor(
    /** HTTP status, or zero for local validation and transport failures. */
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
    readonly baseHash?: string,
    readonly anchorRevision?: number,
  ) {
    super(message);
    this.name = "HostedError";
  }
}

export function invalidRequest(message: string): never {
  throw new HostedError(0, "invalid_request", message);
}

export function baseHashHeader(headers: Headers): string | undefined {
  const hash = headers.get("X-Divina-Base-Hash");
  return hash && /^[0-9a-f]{64}$/.test(hash) ? hash : undefined;
}

export function anchorRevisionHeader(header: string | null): number | undefined {
  if (header === null || !/^[1-9]\d{0,9}$/.test(header)) return;
  const revision = Number(header);
  return revision <= 2_147_483_647 ? revision : undefined;
}

function retryAfter(headers: Headers): number | undefined {
  const value = headers.get("Retry-After");
  if (value === null) return;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mediaType(headers: Headers): string | undefined {
  return headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
}

function redact(value: string, token: string): string {
  const replacement = "[redacted]".includes(token) ? "" : "[redacted]";
  const redacted = value.replaceAll(token, replacement);
  return redacted.includes(token) ? "" : redacted;
}

function problem(response: Response, text: string, token: string): HostedError {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Proxies may return an HTML page or no body.
  }
  const details = isObject(body) && body.status === response.status ? body : undefined;
  const code = typeof details?.code === "string" && /^[a-z0-9_]{1,128}$/.test(details.code)
    ? redact(details.code, token) : "http_error";
  const fallback = `Divina request failed (HTTP ${response.status})`;
  const message = typeof details?.detail === "string" && details.detail.trim()
    ? details.detail : fallback;
  const quotedRevision = response.headers.get("ETag")?.match(/^"(\d+)"$/)?.[1];
  return new HostedError(response.status, code || "http_error", redact(message, token),
    retryAfter(response.headers), baseHashHeader(response.headers), anchorRevisionHeader(quotedRevision ?? null));
}

type Request = {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  accept: string;
  contentType?: string;
  body?: string;
  headers?: Record<string, string>;
  /** Present for endpoints with a server-side replay ledger. */
  write?: WriteOptions;
  readOnly?: true;
};
type Decode<T> = (body: string, headers: Headers) => T;
const transient = new Set([408, 429, 500, 502, 503, 504]);
const maxRetryDelayMs = 5_000;

export class HostedHttp {
  constructor(private readonly token: string, private readonly timeoutMs: number) {}

  async request<T>(url: URL, request: Request, decode: Decode<T>): Promise<T> {
    const { method = "GET", accept, contentType, body, write } = request;
    const headers = bearerHeaders(this.token, { Accept: accept, ...request.headers });
    if (contentType) headers.set("Content-Type", contentType);
    if (body !== undefined && Buffer.byteLength(body) > 65_536) invalidRequest("Request body exceeds 64 KiB");
    if (write) {
      const key = write.idempotencyKey ?? randomUUID();
      if (!/^[!-~]{1,128}$/.test(key)) invalidRequest("Idempotency-Key must contain 1 to 128 visible ASCII characters");
      headers.set("Idempotency-Key", key);
    }
    const retryable = method === "GET" || request.readOnly || write !== undefined;
    for (let attempt = 0; ; attempt++) {
      const signal = AbortSignal.timeout(this.timeoutMs);
      let failure: HostedError | undefined;
      let response: Response | undefined;
      let text: string | undefined;
      try {
        response = await hostedFetch(url, { method, headers, body, signal });
        text = await response.text();
      } catch {
        failure = signal.aborted
          ? new HostedError(0, "timeout", `Divina request timed out after ${this.timeoutMs} ms`)
          : new HostedError(0, "network_error", "Divina network request failed");
        // Preserve known permanent HTTP failures and rate-limit guidance even
        // if a proxy closes or stalls while sending the error body.
        if (response && !response.ok) failure = problem(response, "", this.token);
      }
      if (response && text !== undefined) {
        if (response.ok) {
          try {
            const format = response.headers.get("X-Divina-Format");
            if (format !== null && format !== "0") throw new Error("Unsupported format");
            return decode(text, response.headers);
          } catch {
            throw new HostedError(response.status, "invalid_response", "Divina returned an incompatible response");
          }
        }
        failure = problem(response, text, this.token);
      }
      if (!failure) throw new HostedError(0, "network_error", "Divina response was unavailable");
      const wait = Math.max(100 * 2 ** attempt, failure.retryAfterMs ?? 0);
      if (!retryable || attempt >= 2 || wait > maxRetryDelayMs ||
          (failure.status !== 0 && !transient.has(failure.status))) throw failure;
      await delay(wait);
    }
  }
}
