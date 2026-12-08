import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { SCOPES, sha256, type Scope, type TokenLimiter } from "./auth.js";
import { authenticateHuman, requireAdmin, setAuditActor, type Human } from "./audit.js";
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

  // Token management is an operator write: an administrator's human session, never a token (F-05).
  async function admin<T>(request: Req, readOnly: boolean, work: (client: PoolClient, human: Human) => Promise<T>) {
    return transaction(pool, async (client) => {
      const { org, id } = request.params;
      const human = await authenticateHuman(client, request, org, limiter);
      requireAdmin(human);
      if (id !== undefined && !UUID.test(id)) invalid("id must be a token id");
      await setAuditActor(client, `user:${human.userId}`);
      return work(client, human);
    }, readOnly);
  }

  app.get<{ Params: { org: string } }>(tokensRoute, async (request, reply) => {
    const rows = await admin(request, true, async (client, human) => (await client.query<TokenRow>(
      `${select} ${manageable} order by t.created_at desc, t.id limit ${MAX_LISTED}`,
      [human.orgId, null],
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
      let projectIds: string[] | null = null;
      if (input.project !== null) {
        const project = await client.query<{ id: string }>(
          "select id from projects where org_id = $1 and slug = $2", [caller.orgId, input.project],
        );
        if (!project.rowCount) throw new Problem(404, "project_not_found", "Project not found");
        projectIds = [project.rows[0]!.id];
      }
      const requestHash = sha256(JSON.stringify({ ...input, scopes: [...input.scopes].sort() }));
      if (key !== undefined) {
        const seen = await client.query<{ request_hash: Buffer }>(
          "select request_hash from token_idempotency where org_id = $1 and token_id = $2 and key = $3",
          [caller.orgId, caller.userId, key],
        );
        if (seen.rowCount) {
          if (!seen.rows[0]!.request_hash.equals(requestHash)) {
            throw new Problem(422, "idempotency_key_reuse", "Idempotency-Key was used with a different request");
          }
          throw new Problem(409, "already_created", "This request already created a token; its secret was shown once and cannot be retrieved");
        }
      }
      const id = randomUUID();
      const secret = `dvn_${id}.${caller.orgId}.${randomBytes(32).toString("base64url")}`;
      try {
        await client.query(
          `insert into api_tokens (id, org_id, name, kind, prefix, token_hash, scopes, project_ids, expires_at, created_by_token)
           values ($1, $2, $3, $4, $5, $6, $7, $8, statement_timestamp() + make_interval(days => $9), $10)`,
          [id, caller.orgId, input.name, input.kind, secret.slice(0, 12), sha256(secret), input.scopes,
            projectIds, input.days, null],
        );
        if (key !== undefined) {
          await client.query(
            "insert into token_idempotency (org_id, token_id, key, request_hash, created_token_id) values ($1, $2, $3, $4, $5)",
            [caller.orgId, caller.userId, key, requestHash, id],
          );
        }
      } catch (error) {
        if (databaseCode(error) === "23505") throw new Problem(409, "already_created", "A request with this Idempotency-Key is in progress or done");
        throw error;
      }
      const row = (await client.query<TokenRow>(`${select} and t.id = $2`, [caller.orgId, id])).rows[0]!;
      request.log.info({ requestId: request.id, event: "token.created", actor: `user:${caller.userId}`, tokenId: id }, "audit");
      return { token: secret, item: tokenView(row) };
    });
    return reply.code(201).header("cache-control", "no-store").send(created);
  });

  app.delete<{ Params: { org: string; id: string } }>(`${tokensRoute}/:id`, async (request, reply) => {
    const row = await admin(request, false, async (client, caller) => {
      const { id } = request.params;
      const target = (await client.query<TokenRow>(
        `${select} and t.id = $3 ${manageable}`, [caller.orgId, null, id],
      )).rows[0];
      if (!target) throw new Problem(404, "token_not_found", "Token not found");
      if (!target.revoked_at) {
        await client.query(
          "update api_tokens set revoked_at = statement_timestamp() where org_id = $1 and id = $2 and revoked_at is null",
          [caller.orgId, id],
        );
        request.log.info({ requestId: request.id, event: "token.revoked", actor: `user:${caller.userId}`, tokenId: id }, "audit");
      }
      return (await client.query<TokenRow>(`${select} and t.id = $2`, [caller.orgId, id])).rows[0]!;
    });
    return reply.header("cache-control", "no-store").send({ item: tokenView(row) });
  });
}
