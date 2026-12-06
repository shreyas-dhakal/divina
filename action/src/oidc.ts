import type { StoreInputs } from "./store.js";

interface OidcPorts {
  getIDToken(audience: string): Promise<string>;
  setSecret(token: string): void;
  warning(message: string): void;
  fetcher(url: URL, init: RequestInit): Promise<Response>;
}

const bearer = /^dvn_[a-f0-9-]{36}\.[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/i;

export async function withGitHubOidc(inputs: StoreInputs, audience: string, ports: OidcPorts): Promise<StoreInputs> {
  if (!audience) return inputs;
  if (inputs.store !== "remote" || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(inputs.org)
    || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(inputs.project)) {
    throw new Error('GitHub OIDC requires "store: remote" and explicit "org" and "project" inputs.');
  }
  const url = URL.canParse(inputs.serverUrl) ? new URL(inputs.serverUrl) : undefined;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error('GitHub OIDC requires an explicit HTTPS "server-url" without credentials, a query or a fragment.');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/orgs/${inputs.org}/projects/${inputs.project}/auth/github-oidc`;
  try {
    const assertion = await ports.getIDToken(audience);
    ports.setSecret(assertion);
    const response = await ports.fetcher(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${assertion}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("OIDC exchange rejected");
    }
    const { token } = await response.json() as { token?: unknown };
    if (typeof token !== "string" || !bearer.test(token)) throw new Error("Invalid OIDC exchange response");
    ports.setSecret(token);
    return { ...inputs, oidcToken: token };
  } catch {
    if (!inputs.token) {
      throw new Error("Divina GitHub OIDC authentication failed. Check the job permission and the server mapping.");
    }
    ports.warning("Divina GitHub OIDC authentication failed. Using the supplied token input.");
    return inputs;
  }
}
