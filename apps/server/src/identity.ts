import type { PoolClient } from "pg";
import { authenticate, type Role } from "./auth.js";
import { Problem } from "./problem.js";

/** Where a human session came from. `oidc` is reserved for the identity provider flow. */
export type SessionSource = "token" | "oidc";

/** A person the server has verified. Sessions are minted only from one of these. */
export interface VerifiedIdentity {
  orgId: string;
  source: SessionSource;
  /** Stable id at the provider (OIDC `sub`), or the issuing token id for the interim path. */
  subject: string;
  email?: string;
  name?: string;
  role: Role;
  /** Set when the identity is only as valid as an API token (interim sign-in). */
  issuerTokenId?: string;
}

/**
 * The seam for SSO. A provider turns whatever the user presented (a token today; an
 * authorisation code plus PKCE verifier for OIDC) into a VerifiedIdentity. Nothing outside
 * this file knows which provider ran.
 */
export interface IdentityProvider {
  readonly id: string;
  verify(client: PoolClient, credential: string | undefined): Promise<VerifiedIdentity>;
}

/** Interim: an org-wide API token with the admin scope signs in as an administrator. */
export const tokenIdentityProvider: IdentityProvider = {
  id: "token",
  async verify(client, credential) {
    const token = await authenticate(client, credential);
    if (!token.scopes.includes("admin")) {
      throw new Problem(403, "insufficient_scope", "Token sign-in needs a token with the admin scope");
    }
    if (token.project_ids !== null) {
      throw new Problem(403, "project_forbidden", "Token sign-in needs an organization-wide token");
    }
    return { orgId: token.org_id, source: "token", subject: token.id, role: "admin", issuerTokenId: token.id };
  },
};

export interface OidcConfig {
  issuer: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  /** Claim that carries the Divina role, for example `divina_role`. */
  roleClaim: string;
}

export interface AuthConfig {
  /** Interim token sign-in. Turn it off once an OIDC provider is in place. */
  tokenSignIn: boolean;
  /** Parsed and validated provider settings. No provider is hard-coded: the issuer comes from env. */
  oidc: OidcConfig | null;
}

function url(name: string, value: string, httpsOnly: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(httpsOnly === false && local)) throw new Error(`${name} must use https`);
  if (parsed.username || parsed.password || parsed.hash) throw new Error(`${name} must not carry credentials or a fragment`);
  return parsed.href;
}

/**
 * Reads the provider configuration from env. The OIDC settings are validated so a bad
 * deployment fails at start-up, but the authorisation-code flow itself is not implemented yet
 * (see docs/security/server-review.md F-05): configuring OIDC does not enable it.
 */
export function readAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const tokenSignIn = (env.DIVINA_TOKEN_SIGNIN ?? "true") !== "false";
  const issuer = env.DIVINA_OIDC_ISSUER;
  if (!issuer) return { tokenSignIn, oidc: null };
  const clientId = env.DIVINA_OIDC_CLIENT_ID;
  const redirect = env.DIVINA_OIDC_REDIRECT_URI;
  if (!clientId || !redirect) throw new Error("DIVINA_OIDC_CLIENT_ID and DIVINA_OIDC_REDIRECT_URI are required with DIVINA_OIDC_ISSUER");
  const scopes = (env.DIVINA_OIDC_SCOPES ?? "openid email profile").split(/\s+/).filter(Boolean);
  if (!scopes.includes("openid")) throw new Error("DIVINA_OIDC_SCOPES must include openid");
  return {
    tokenSignIn,
    oidc: {
      issuer: url("DIVINA_OIDC_ISSUER", issuer, true),
      clientId,
      redirectUri: url("DIVINA_OIDC_REDIRECT_URI", redirect, false),
      scopes,
      roleClaim: env.DIVINA_OIDC_ROLE_CLAIM ?? "divina_role",
    },
  };
}
