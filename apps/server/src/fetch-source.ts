import { BlockList, isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";

/**
 * SSRF-safe fetch of a PUBLIC document by URL.
 *
 * Rules: https only, port 443 only, no credentials in the URL, every address the host resolves to must be
 * public (loopback, private, link-local, CGNAT, metadata, multicast, reserved are refused), the connection is
 * pinned to the address that was checked (no second DNS lookup, so no DNS rebinding), redirects are followed
 * manually (max 3) and every hop is re-validated, total timeout, response size cap, content-type allowlist, and
 * only a fixed set of request headers is sent (never cookies or authorization).
 *
 * `policy` exists so tests can reach a local http server. It is not reachable from configuration or the API.
 */
export class FetchBlocked extends Error {
  constructor(readonly code: FetchErrorCode, detail: string) {
    super(detail);
  }
}

export type FetchErrorCode =
  | "url_invalid" | "url_scheme" | "url_credentials" | "url_port" | "url_blocked" | "url_unresolvable"
  | "fetch_redirects" | "fetch_timeout" | "fetch_too_large" | "fetch_content_type" | "fetch_status"
  | "fetch_encoding" | "fetch_failed";

export interface FetchPolicy {
  allowHttp?: boolean;
  /** Ports accepted besides 443 (443 is always accepted for https). */
  allowedPorts?: number[];
  /** Exact IP strings exempt from the block list (tests only). */
  allowAddresses?: string[];
  /** Replaces DNS (tests only). */
  lookup?: (hostname: string) => Promise<string[]>;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
}

export const FETCH_DEFAULTS = { maxBytes: 1024 * 1024, timeoutMs: 10_000, maxRedirects: 3 };
const ALLOWED_TYPES = ["text/plain", "text/markdown", "text/html"];

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32],
  ["64:ff9b::", 96], ["100::", 64], ["2002::", 16], ["2001::", 32],
] as const) blocked.addSubnet(net, prefix, "ipv6");

/** True when the address must never be fetched. Unparseable input counts as blocked. */
export function isBlockedAddress(address: string): boolean {
  let ip = address.replace(/^\[|\]$/g, "");
  const family = isIP(ip);
  if (family === 0) return true;
  if (family === 6) {
    // IPv4-mapped (::ffff:a.b.c.d or ::ffff:7f00:1): judge the embedded IPv4 address.
    const mapped = /^::ffff:(.+)$/i.exec(ip);
    if (mapped) {
      const rest = mapped[1]!;
      if (isIP(rest) === 4) return isBlockedAddress(rest);
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
      if (!hex) return true;
      const n = (parseInt(hex[1]!, 16) << 16) | parseInt(hex[2]!, 16);
      return isBlockedAddress([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."));
    }
    return blocked.check(ip, "ipv6");
  }
  return blocked.check(ip, "ipv4");
}

async function resolveHost(hostname: string, policy: FetchPolicy): Promise<string[]> {
  if (isIP(hostname)) return [hostname];
  try {
    if (policy.lookup) return await policy.lookup(hostname);
    return (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => a.address);
  } catch {
    throw new FetchBlocked("url_unresolvable", "Host could not be resolved");
  }
}

/** Validate a URL and return the vetted address to connect to. Throws FetchBlocked. */
export async function vetUrl(raw: string, policy: FetchPolicy = {}): Promise<{ url: URL; address: string }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchBlocked("url_invalid", "URL is not valid");
  }
  if (url.protocol !== "https:" && !(policy.allowHttp && url.protocol === "http:")) {
    throw new FetchBlocked("url_scheme", "Only https URLs can be fetched");
  }
  if (url.username || url.password) throw new FetchBlocked("url_credentials", "URLs with credentials are refused");
  const defaultPort = url.protocol === "https:" ? 443 : 80;
  const port = url.port ? Number(url.port) : defaultPort;
  if (port !== 443 && !(policy.allowedPorts ?? []).includes(port) && !(policy.allowHttp && port === 80)) {
    throw new FetchBlocked("url_port", "Only the default https port can be fetched");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!hostname || hostname.endsWith(".")) {
    // A trailing dot is a legal FQDN but a classic filter bypass; refuse rather than normalise.
    if (!isIP(hostname)) throw new FetchBlocked("url_invalid", "URL host is not valid");
  }
  const addresses = await resolveHost(hostname, policy);
  if (!addresses.length) throw new FetchBlocked("url_unresolvable", "Host could not be resolved");
  const exempt = new Set(policy.allowAddresses ?? []);
  for (const address of addresses) {
    if (isBlockedAddress(address) && !exempt.has(address)) {
      throw new FetchBlocked("url_blocked", "URL resolves to a non-public address");
    }
  }
  return { url, address: addresses[0]! };
}

export interface FetchedDocument {
  text: string;
  contentType: string;
  finalUrl: string;
  bytes: number;
}

function once(url: URL, address: string, timeoutLeft: number, maxBytes: number): Promise<
  { status: number; location?: string; contentType: string; body: Buffer; encoding?: string }
> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const family = isIP(address);
    let settled = false;
    const done = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    const req = client.request({
      protocol: url.protocol,
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      // Pin to the vetted address: no second DNS resolution happens for this connection.
      lookup: (_host, _options, cb) => (cb as (e: null, a: string, f: number) => void)(null, address, family),
      headers: { "user-agent": "divina-importer/0", accept: "text/markdown, text/plain, text/html;q=0.8", "accept-encoding": "identity" },
      agent: false,
    }, (res) => {
      const status = res.statusCode ?? 0;
      const header = (name: string) => {
        const v = res.headers[name];
        return Array.isArray(v) ? v[0] : v;
      };
      const contentType = (header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      const encoding = header("content-encoding");
      if (status >= 300 && status < 400) {
        res.resume();
        return done(() => resolve({ status, location: header("location"), contentType, body: Buffer.alloc(0) }));
      }
      const declared = Number(header("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        res.destroy();
        return done(() => reject(new FetchBlocked("fetch_too_large", "Response is larger than the size limit")));
      }
      if (status === 200 && !ALLOWED_TYPES.includes(contentType)) {
        res.destroy();
        return done(() => reject(new FetchBlocked("fetch_content_type", "Content type is not text/plain, text/markdown or text/html")));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy();
          return done(() => reject(new FetchBlocked("fetch_too_large", "Response is larger than the size limit")));
        }
        chunks.push(chunk);
      });
      res.on("end", () => done(() => resolve({ status, contentType, body: Buffer.concat(chunks), encoding })));
      res.on("error", () => done(() => reject(new FetchBlocked("fetch_failed", "Fetching the document failed"))));
    });
    const timer = setTimeout(() => {
      req.destroy();
      done(() => reject(new FetchBlocked("fetch_timeout", "Fetching the document timed out")));
    }, timeoutLeft);
    req.on("error", () => done(() => reject(new FetchBlocked("fetch_failed", "Fetching the document failed"))));
    req.end();
  });
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Crude, dependency-free HTML to text. Good enough to hand a terms page to the extractor; not a renderer. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, level: string, inner: string) => `\n\n${"#".repeat(Number(level))} ${inner}\n\n`)
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/section|\/article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isInteger(code) && code > 31 && code < 0x110000 && !(code >= 0xd800 && code < 0xe000) ? String.fromCodePoint(code) : " ";
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function fetchPublicDocument(rawUrl: string, policy: FetchPolicy = {}): Promise<FetchedDocument> {
  const maxBytes = policy.maxBytes ?? FETCH_DEFAULTS.maxBytes;
  const maxRedirects = policy.maxRedirects ?? FETCH_DEFAULTS.maxRedirects;
  const deadline = Date.now() + (policy.timeoutMs ?? FETCH_DEFAULTS.timeoutMs);
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const { url, address } = await vetUrl(current, policy);
    const left = deadline - Date.now();
    if (left <= 0) throw new FetchBlocked("fetch_timeout", "Fetching the document timed out");
    const res = await once(url, address, left, maxBytes);
    if (res.status >= 300 && res.status < 400) {
      if (!res.location) throw new FetchBlocked("fetch_status", "Redirect without a location");
      try {
        current = new URL(res.location, url).href;
      } catch {
        throw new FetchBlocked("url_invalid", "Redirect target is not valid");
      }
      continue;
    }
    if (res.status !== 200) throw new FetchBlocked("fetch_status", `Server answered ${res.status}`);
    if (res.encoding && res.encoding.toLowerCase() !== "identity") {
      throw new FetchBlocked("fetch_encoding", "Compressed responses are not accepted");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(res.body);
    } catch {
      throw new FetchBlocked("fetch_encoding", "Response is not valid UTF-8");
    }
    if (res.contentType === "text/html") text = htmlToText(text);
    return { text, contentType: res.contentType, finalUrl: url.href, bytes: res.body.length };
  }
  throw new FetchBlocked("fetch_redirects", "Too many redirects");
}
