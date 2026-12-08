import { createHash, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { setTenant } from "./db.js";
import { Problem } from "./problem.js";

export const SCOPES = [
  "promises:read", "promises:write", "admin", "findings:write", "findings:read",
  "impact:read", "approvals:request", "sync:write",
] as const;
export type Scope = (typeof SCOPES)[number];
export type Role = "admin" | "editor" | "approver" | "viewer";
/**
 * Operator routes: a human session whose membership role is listed. API tokens get
 * `403 human_required` unless `token` is set, in which case a token is also accepted and
 * checked against the route's scopes as usual (the machine path, for example `sync:write`).
 */
export type Access = { readonly human: readonly Role[]; readonly token?: true };
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const bearer = new RegExp(`^Bearer (dvn_(${uuid})\\.(${uuid})\\.[A-Za-z0-9_-]{43})$`, "i");
const dummyHash = Buffer.alloc(32);

export function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export interface Token {
  org_id: string;
  id: string;
  scopes: Scope[];
  project_ids: string[] | null;
  /** The audit and provenance identity: `token:<id>`, or `user:<id>` for a human session. */
  actor: string;
}

export class TokenLimiter {
  private readonly counters = new Map<string, { count: number; until: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly message = "Token rate limit exceeded",
    private readonly maxKeys = Number.POSITIVE_INFINITY,
  ) {}

  sweep(): void {
    const now = Date.now();
    for (const [id, entry] of this.counters) {
      if (entry.until <= now) this.counters.delete(id);
    }
  }

  check(id: string): void {
    const now = Date.now();
    const entry = this.counters.get(id);
    if (!entry && this.counters.size >= this.maxKeys) {
      throw new Problem(429, "rate_limited", this.message, { "retry-after": String(this.windowMs / 1000) });
    }
    if (!entry || entry.until <= now) {
      this.counters.set(id, { count: 1, until: now + this.windowMs });
    } else if (entry.count >= this.limit) {
      throw new Problem(429, "rate_limited", this.message, {
        "retry-after": String(Math.ceil((entry.until - now) / 1000)),
      });
    } else {
      entry.count++;
    }
  }
}

const tokenUseDue = "(last_used_at is null or last_used_at <= statement_timestamp() - interval '5 minutes')";

export async function recordTokenUse(client: PoolClient, token: Token): Promise<void> {
  await setTenant(client, token.org_id);
  await client.query(`
    update api_tokens set last_used_at = statement_timestamp()
    where org_id = $1 and id = $2 and ${tokenUseDue}`, [token.org_id, token.id]);
}

export async function authenticate(client: PoolClient, authorization?: string): Promise<Token & { useDue: boolean }> {
  const invalid = new Problem(401, "invalid_token", "Bearer token is missing, invalid, expired or revoked", {
    "www-authenticate": "Bearer",
  });
  const match = authorization?.match(bearer);
  if (!match) throw invalid;
  const [, secret, tokenId, orgId] = match;
  // The bearer carries public UUID selectors. Before verification, only consult api_tokens
  // behind RLS. The route's org slug is never used to set the transaction's tenant.
  await setTenant(client, orgId!);
  const { rows: [row] } = await client.query<Token & { token_hash: Buffer; usable: boolean; useDue: boolean }>(
    `select id, org_id, token_hash, scopes, project_ids, ${tokenUseDue} as "useDue",
       revoked_at is null and expires_at > statement_timestamp() as usable
     from api_tokens where org_id = $1 and id = $2`,
    [orgId, tokenId],
  );
  const stored = row?.token_hash.length === 32 ? row.token_hash : dummyHash;
  if (!timingSafeEqual(sha256(secret!), stored) || !row?.usable) throw invalid;
  return {
    id: row.id, org_id: row.org_id, scopes: row.scopes, project_ids: row.project_ids,
    actor: `token:${row.id}`, useDue: row.useDue,
  };
}
