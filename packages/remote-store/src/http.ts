/** Connection options shared by the two hosted clients. */
export interface HostedConnection {
  url: string;
  org: string;
  project: string;
  token: string;
  timeoutMs?: number;
}

export function orgUrl(options: HostedConnection): URL {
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
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/v1/orgs/${encodeURIComponent(options.org)}`;
  return base;
}

export function projectPath(project: string): string {
  return `/projects/${encodeURIComponent(project)}`;
}

export function bearerHeaders(token: string, init: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

export function hostedFetch(url: URL, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, redirect: "manual" });
}
