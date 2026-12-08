import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { sha256, TokenLimiter } from "./auth.js";
import { authenticateHuman, invalidSession, requireAdmin, setAuditActor, UUID } from "./audit.js";
import { databaseCode, transaction } from "./db.js";
import { readAuthConfig, tokenIdentityProvider, type AuthConfig, type IdentityProvider, type VerifiedIdentity } from "./identity.js";
import { invalid, Problem } from "./problem.js";
import { ORG_SLUG } from "./validation.js";

export interface SessionOptions {
  /** Absolute session lifetime. Default 8 hours, at most 24. Rotation does not extend it. */
  ttlSeconds?: number;
  /** Sign-in attempts per remote address per window. Counted whether or not they succeed. */
  signInPerAddress?: number;
  /** Sign-in attempts per organisation selector per window. */
  signInPerOrg?: number;
  signInWindowMs?: number;
  auth?: AuthConfig;
}

const base = "/v1/orgs/:org";
type Params = { org: string; id?: string };
type Req = FastifyRequest<{ Params: Params }>;

/** `dvs_<org uuid>.<256-bit secret>`. Only its SHA-256 is stored. */
function newSecret(orgId: string): string {
  return `dvs_${orgId}.${randomBytes(32).toString("base64url")}`;
}

interface SessionView {
  id: string; userId: string; role: string; source: string;
  createdAt: Date; rotatedAt: Date | null; expiresAt: Date;
}
const view = (row: SessionView) => ({
  id: row.id, userId: row.userId, role: row.role, source: row.source,
  createdAt: row.createdAt.toISOString(), rotatedAt: row.rotatedAt?.toISOString() ?? null,
  expiresAt: row.expiresAt.toISOString(),
});
const columns = `s.id, s.user_id as "userId", m.role, s.source, s.created_at as "createdAt",
  s.rotated_at as "rotatedAt", s.expires_at as "expiresAt"`;

export function registerSessions(app: FastifyInstance, pool: Pool, limiter: TokenLimiter, options: SessionOptions = {}): void {
  const fromEnv = (name: string) => {
    const value = process.env[name];
    return value && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : undefined;
  };
  const ttl = options.ttlSeconds ?? fromEnv("DIVINA_SESSION_TTL_SECONDS") ?? 8 * 3600;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 86_400) throw new Error("Session lifetime must be 60 to 86400 seconds");
  const auth = options.auth ?? readAuthConfig();
  const window = options.signInWindowMs ?? 5 * 60_000;
  // A dedicated limiter: password-style guessing against sign-in must not share the request budget.
  const perAddress = new TokenLimiter(options.signInPerAddress ?? fromEnv("DIVINA_SIGNIN_PER_ADDRESS") ?? 10, window, "Too many sign-in attempts from this address", 50_000);
  const perOrg = new TokenLimiter(options.signInPerOrg ?? fromEnv("DIVINA_SIGNIN_PER_ORG") ?? 60, window, "Too many sign-in attempts for this organization", 10_000);
  const timer = setInterval(() => { perAddress.sweep(); perOrg.sweep(); }, 60_000).unref();
  app.addHook("onClose", async () => clearInterval(timer));

  const providers = new Map<string, IdentityProvider>();
  if (auth.tokenSignIn) providers.set("token", tokenIdentityProvider);

  async function issue(client: PoolClient, identity: VerifiedIdentity, hash: Buffer) {
    if (identity.source !== "token" || !identity.issuerTokenId) {
      throw new Problem(501, "not_implemented", "This sign-in method is not implemented");
    }
    try {
      const { rows: [row] } = await client.query<{ out_session: string; out_user: string; out_expires: Date }>(
        "select * from issue_token_session($1, $2, $3, $4)", [identity.orgId, identity.issuerTokenId, hash, ttl]);
      return row!;
    } catch (error) {
      if (databaseCode(error) === "42501") throw new Problem(403, "signin_refused", "This token cannot sign in");
      throw error;
    }
  }

  app.post<{ Params: Params }>(`${base}/auth/token-signin`, async (request, reply) => {
    perAddress.check(request.ip);
    const { org } = request.params;
    if (!ORG_SLUG.test(org)) invalid("org must be a valid organization slug");
    perOrg.check(org);
    const provider = providers.get("token");
    if (!provider) throw new Problem(404, "signin_disabled", "Token sign-in is disabled");
    const body = await transaction(pool, async (client) => {
      const identity = await provider.verify(client, request.headers.authorization);
      const found = await client.query("select 1 from orgs where id = $1 and slug = $2", [identity.orgId, org]);
      if (!found.rowCount) throw new Problem(403, "tenant_forbidden", "Credential cannot access this organization");
      const secret = newSecret(identity.orgId);
      const row = await issue(client, identity, sha256(secret));
      request.log.info({ requestId: request.id, event: "session.issued", provider: provider.id, sessionId: row.out_session }, "audit");
      return {
        session: secret, id: row.out_session, expiresAt: row.out_expires.toISOString(),
        user: { id: row.out_user, role: identity.role }, source: identity.source,
      };
    });
    return reply.code(201).header("cache-control", "no-store").send(body);
  });

  async function human<T>(
    request: Req, readOnly: boolean, work: (client: PoolClient, who: Awaited<ReturnType<typeof authenticateHuman>>) => Promise<T>,
  ) {
    return transaction(pool, async (client) => {
      const who = await authenticateHuman(client, request, request.params.org, limiter);
      await setAuditActor(client, `user:${who.userId}`);
      return work(client, who);
    }, readOnly);
  }

  app.get<{ Params: Params }>(`${base}/auth/session`, async (request, reply) => {
    const item = await human(request, true, async (client, who) => (await client.query<SessionView>(
      `select ${columns} from approval_sessions s join memberships m using (org_id, user_id)
       where s.org_id = $1 and s.id = $2`, [who.orgId, who.sessionId])).rows[0]!);
    return reply.header("cache-control", "no-store").send(view(item));
  });

  // Rotation swaps the secret in place and keeps the absolute expiry: a stolen older cookie
  // stops working. Match the authenticated hash again so a concurrent request can rotate it only once.
  app.post<{ Params: Params }>(`${base}/auth/session/rotate`, async (request, reply) => {
    const body = await human(request, false, async (client, who) => {
      const secret = newSecret(who.orgId);
      const { rows: [row] } = await client.query<{ expires_at: Date }>(
        `update approval_sessions set secret_hash = $3, rotated_at = statement_timestamp()
         where org_id = $1 and id = $2 and secret_hash = $4 and revoked_at is null
           and expires_at > clock_timestamp() returning expires_at`,
        [who.orgId, who.sessionId, sha256(secret), who.sessionHash]);
      if (!row) throw invalidSession();
      return { session: secret, id: who.sessionId, expiresAt: row.expires_at.toISOString() };
    });
    return reply.header("cache-control", "no-store").send(body);
  });

  app.post<{ Params: Params }>(`${base}/auth/logout`, async (request, reply) => {
    await human(request, false, async (client, who) => {
      await client.query(
        "update approval_sessions set revoked_at = statement_timestamp() where org_id = $1 and id = $2 and revoked_at is null",
        [who.orgId, who.sessionId]);
    });
    return reply.header("cache-control", "no-store").send({ revoked: true });
  });

  app.get<{ Params: Params }>(`${base}/sessions`, async (request, reply) => {
    const items = await human(request, true, async (client, who) => {
      requireAdmin(who);
      return (await client.query<SessionView>(
        `select ${columns} from approval_sessions s join memberships m using (org_id, user_id)
         left join api_tokens t on t.org_id = s.org_id and t.id = s.issuer_token_id
         where s.org_id = $1 and s.revoked_at is null and s.expires_at > statement_timestamp()
           and (s.issuer_token_id is null or (t.revoked_at is null and t.expires_at > statement_timestamp()))
         order by s.created_at desc, s.id limit 200`, [who.orgId])).rows;
    });
    return reply.header("cache-control", "no-store").send({ items: items.map(view) });
  });

  app.delete<{ Params: Params }>(`${base}/sessions/:id`, async (request, reply) => {
    const { id } = request.params;
    if (!id || !UUID.test(id)) invalid("id must be a session id");
    await human(request, false, async (client, who) => {
      requireAdmin(who);
      const done = await client.query(
        `update approval_sessions set revoked_at = statement_timestamp()
         where org_id = $1 and id = $2 and revoked_at is null`, [who.orgId, id]);
      if (!done.rowCount) throw new Problem(404, "session_not_found", "Active session not found");
    });
    return reply.header("cache-control", "no-store").send({ revoked: true });
  });
}
