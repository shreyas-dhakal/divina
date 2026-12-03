import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { authenticate, SCOPES, sha256, type Scope, type Token, type TokenLimiter } from "./auth.js";
import { databaseCode, transaction } from "./db.js";
import { invalid, Problem } from "./problem.js";
import { ORG_SLUG, PROJECT_SLUG } from "./validation.js";

const tokensRoute = "/v1/orgs/:org/tokens";
const KINDS = ["agent", "ci", "service"] as const;
type Kind = (typeof KINDS)[number];
const MAX_DAYS = 365;
const MAX_LISTED = 500;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

interface TokenRow {
  id: string;
  name: string;
  kind: Kind;
  prefix: string;
  scopes: Scope[];
  project_ids: string[] | null;
  project_slugs: string[];
  created_at: Date;
  expires_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  expired: boolean;
}

/** The public view of a token. The hash and the secret are never part of it. */
export function tokenView(row: TokenRow) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    prefix: row.prefix,
    scopes: row.scopes,
    projects: row.project_ids === null ? null : row.project_slugs,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    status: row.revoked_at ? "revoked" : row.expired ? "expired" : "active",
  };
}

const select = `
  select t.id, t.name, t.kind, t.prefix, t.scopes, t.project_ids,
    coalesce((select array_agg(p.slug order by p.slug) from projects p
      where p.org_id = t.org_id and p.id = any(t.project_ids)), '{}') as project_slugs,
    t.created_at, t.expires_at, t.last_used_at, t.revoked_at,
    t.expires_at <= statement_timestamp() as expired
  from api_tokens t where t.org_id = $1`;
// A project-restricted admin only manages tokens confined to its own projects.
const manageable = "and ($2::uuid[] is null or (t.project_ids is not null and t.project_ids <@ $2::uuid[]))";

interface Input { name: string; kind: Kind; scopes: Scope[]; project: string | null; days: number }

function readInput(body: unknown): Input {
  if (typeof body !== "object" || body === null || Array.isArray(body)) invalid("Body must be a JSON object");
  const b = body as Record<string, unknown>;
  for (const key of Object.keys(b)) {
    if (!["name", "kind", "scopes", "project", "expiresInDays"].includes(key)) invalid(`Unknown field "${key}"`);
  }
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) invalid("name must be 1 to 80 printable characters");
  if (!KINDS.includes(b.kind as Kind)) invalid(`kind must be one of ${KINDS.join(", ")}`);
  if (!Array.isArray(b.scopes) || !b.scopes.length || b.scopes.length > SCOPES.length
    || b.scopes.some((s) => !SCOPES.includes(s as Scope))) {
    invalid(`scopes must be a non-empty list of: ${SCOPES.join(", ")}`);
  }
  const project = b.project ?? null;
  if (project !== null && (typeof project !== "string" || !PROJECT_SLUG.test(project))) {
    invalid("project must be a project slug or null");
  }
  const days = b.expiresInDays ?? 30;
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > MAX_DAYS) {
    invalid(`expiresInDays must be an integer from 1 to ${MAX_DAYS}`);
  }
  return { name, kind: b.kind as Kind, scopes: [...new Set(b.scopes as Scope[])], project, days: days as number };
}

export function registerTokenRoutes(app: FastifyInstance, pool: Pool, limiter: TokenLimiter): void {
  type Req = FastifyRequest<{ Params: { org: string; id?: string } }>;

  async function admin<T>(request: Req, readOnly: boolean, work: (client: PoolClient, token: Token) => Promise<T>) {
    return transaction(pool, async (client) => {
      const token = await authenticate(client, request.headers.authorization);
      limiter.check(token.id);
      if (!token.scopes.includes("admin")) {
        throw new Problem(403, "insufficient_scope", "Bearer token lacks the required scope");
      }
      const { org, id } = request.params;
      if (!ORG_SLUG.test(org)) invalid("org must be a valid organization slug");
      if (id !== undefined && !UUID.test(id)) invalid("id must be a token id");
      const found = await client.query("select 1 from orgs where id = $1 and slug = $2", [token.org_id, org]);
      if (!found.rowCount) throw new Problem(403, "tenant_forbidden", "Bearer token cannot access this organization");
      return work(client, token);
    }, readOnly);
  }

  app.get<{ Params: { org: string } }>(tokensRoute, async (request, reply) => {
    const rows = await admin(request, true, async (client, token) => (await client.query<TokenRow>(
      `${select} ${manageable} order by t.created_at desc, t.id limit ${MAX_LISTED}`,
      [token.org_id, token.project_ids],
    )).rows);
    return reply.header("cache-control", "no-store").send({ items: rows.map(tokenView) });
  });

  app.post<{ Params: { org: string } }>(tokensRoute, async (request, reply) => {
    const created = await admin(request, false, async (client, caller) => {
      const input = readInput(request.body);
      const key = request.headers["idempotency-key"];
      if (key !== undefined && (typeof key !== "string" || !/^[!-~]{1,128}$/.test(key))) {
        invalid("Idempotency-Key must have 1 to 128 visible ASCII characters");
      }
      // No privilege escalation: a token can only mint tokens that are no stronger than itself.
      const extra = input.scopes.filter((scope) => !caller.scopes.includes(scope));
      if (extra.length) throw new Problem(403, "scope_escalation", `Cannot grant scopes the calling token lacks: ${extra.join(", ")}`);
      let projectIds: string[] | null = null;
      if (input.project !== null) {
        const project = await client.query<{ id: string }>(
          "select id from projects where org_id = $1 and slug = $2", [caller.org_id, input.project],
        );
        if (!project.rowCount) throw new Problem(404, "project_not_found", "Project not found");
        projectIds = [project.rows[0]!.id];
      }
      if (caller.project_ids && (!projectIds || projectIds.some((id) => !caller.project_ids!.includes(id)))) {
        throw new Problem(403, "project_forbidden", "Bearer token cannot grant access to that project scope");
      }
      const requestHash = sha256(JSON.stringify({ ...input, scopes: [...input.scopes].sort() }));
      if (key !== undefined) {
        const seen = await client.query<{ request_hash: Buffer }>(
          "select request_hash from token_idempotency where org_id = $1 and token_id = $2 and key = $3",
          [caller.org_id, caller.id, key],
        );
        if (seen.rowCount) {
          if (!seen.rows[0]!.request_hash.equals(requestHash)) {
            throw new Problem(422, "idempotency_key_reuse", "Idempotency-Key was used with a different request");
          }
          throw new Problem(409, "already_created", "This request already created a token; its secret was shown once and cannot be retrieved");
        }
      }
      const id = randomUUID();
      const secret = `dvn_${id}.${caller.org_id}.${randomBytes(32).toString("base64url")}`;
      try {
        await client.query(
          `insert into api_tokens (id, org_id, name, kind, prefix, token_hash, scopes, project_ids, expires_at, created_by_token)
           values ($1, $2, $3, $4, $5, $6, $7, $8, statement_timestamp() + make_interval(days => $9), $10)`,
          [id, caller.org_id, input.name, input.kind, secret.slice(0, 12), sha256(secret), input.scopes,
            projectIds, input.days, caller.id],
        );
        if (key !== undefined) {
          await client.query(
            "insert into token_idempotency (org_id, token_id, key, request_hash, created_token_id) values ($1, $2, $3, $4, $5)",
            [caller.org_id, caller.id, key, requestHash, id],
          );
        }
      } catch (error) {
        if (databaseCode(error) === "23505") throw new Problem(409, "already_created", "A request with this Idempotency-Key is in progress or done");
        throw error;
      }
      const row = (await client.query<TokenRow>(`${select} and t.id = $2`, [caller.org_id, id])).rows[0]!;
      request.log.info({ requestId: request.id, event: "token.created", actor: caller.id, tokenId: id }, "audit");
      return { token: secret, item: tokenView(row) };
    });
    return reply.code(201).header("cache-control", "no-store").send(created);
  });

  app.delete<{ Params: { org: string; id: string } }>(`${tokensRoute}/:id`, async (request, reply) => {
    const row = await admin(request, false, async (client, caller) => {
      const { id } = request.params;
      if (id === caller.id) {
        throw new Problem(409, "self_revoke", "A token cannot revoke itself; use another admin token");
      }
      const target = (await client.query<TokenRow>(
        `${select} and t.id = $3 ${manageable}`, [caller.org_id, caller.project_ids, id],
      )).rows[0];
      if (!target) throw new Problem(404, "token_not_found", "Token not found");
      if (!target.revoked_at) {
        await client.query(
          "update api_tokens set revoked_at = statement_timestamp(), revoked_by_token = $3 where org_id = $1 and id = $2 and revoked_at is null",
          [caller.org_id, id, caller.id],
        );
        request.log.info({ requestId: request.id, event: "token.revoked", actor: caller.id, tokenId: id }, "audit");
      }
      return (await client.query<TokenRow>(`${select} and t.id = $2`, [caller.org_id, id])).rows[0]!;
    });
    return reply.header("cache-control", "no-store").send({ item: tokenView(row) });
  });
}
