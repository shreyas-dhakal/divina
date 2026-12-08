import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { sha256, type Role, type TokenLimiter } from "./auth.js";
import { setTenant, transaction } from "./db.js";
import { invalid, Problem } from "./problem.js";
import { ORG_SLUG } from "./validation.js";
import { setSourceReader } from "./source-visibility.js";

export const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const sessionBearer = new RegExp(`^Bearer (dvs_(${UUID.source.slice(1, -1)})\\.[A-Za-z0-9_-]{43})$`, "i");

export type Human = { orgId: string; userId: string; role: Role; sessionId: string };

export function invalidSession(): Problem {
  return new Problem(401, "invalid_session", "A valid human session is required", { "www-authenticate": "Bearer" });
}

export async function checkOrg(client: PoolClient, orgId: string, slug: string) {
  if (!ORG_SLUG.test(slug)) invalid("org must be a valid organization slug");
  const org = await client.query("select from orgs where id = $1 and slug = $2", [orgId, slug]);
  if (!org.rowCount) throw new Problem(403, "tenant_forbidden", "Credential cannot access this organization");
}

export async function setAuditActor(client: PoolClient, actor: string) {
  await client.query("select set_config('app.audit_actor', $1, true)", [actor]);
}

export async function authenticateHuman(client: PoolClient, request: FastifyRequest, org: string, limiter: TokenLimiter) {
  const authorization = request.headers.authorization;
  if (/^Bearer dvn_/i.test(authorization ?? "")) {
    throw new Problem(403, "human_required", "A human session is required");
  }
  const match = authorization?.match(sessionBearer);
  if (!match) throw invalidSession();
  const [, secret, candidateOrg] = match;
  const sessionHash = sha256(secret!);
  await setTenant(client, candidateOrg!);
  const { rows: [human] } = await client.query<Human>(`
    select s.org_id as "orgId", s.user_id as "userId", m.role, s.id as "sessionId"
    from approval_sessions s join memberships m using (org_id, user_id)
    left join api_tokens t on t.org_id = s.org_id and t.id = s.issuer_token_id
    where s.org_id = $1 and s.secret_hash = $2
      and s.revoked_at is null and s.expires_at > statement_timestamp()
      and (s.issuer_token_id is null or (t.revoked_at is null and t.expires_at > statement_timestamp()))`,
  [candidateOrg, sessionHash]);
  if (!human) throw invalidSession();
  limiter.check(`user:${human.userId}`);
  await checkOrg(client, human.orgId, org);
  await setSourceReader(client, `user:${human.userId}`);
  return { ...human, sessionHash };
}

export function requireAdmin(human: Human) {
  if (human.role !== "admin") throw new Problem(403, "admin_required", "An administrator session is required");
}

type AuditRow = { seq: string; canonical: string; prevHash: string | null; hash: string };
const auditColumns = `a.seq, audit_canonical(a) as canonical, encode(a.prev_hash, 'hex') as "prevHash", encode(a.hash, 'hex') as hash`;
const csvFields = ["orgId", "seq", "at", "actorKind", "actorId", "action", "subjectKind", "subjectId", "data", "prevHash", "hash", "canonical"];

async function* auditLines(pool: Pool, human: Human, through: string, format: "ndjson" | "csv") {
  if (format === "csv") yield csvFields.join(",") + "\r\n";
  let after = "0";
  while (after !== through) {
    const rows = await transaction(pool, async (client) => {
      await setTenant(client, human.orgId);
      await setSourceReader(client, `user:${human.userId}`);
      return (await client.query<AuditRow>(`
        select ${auditColumns} from audit_events a
        where a.org_id = $1 and a.seq > $2 and a.seq <= $3
          and case a.subject_kind
            when 'promise' then promise_is_visible(a.org_id, a.subject_id::uuid, null)
            when 'source_document' then source_is_visible(a.org_id, a.subject_id::uuid, null)
            when 'import_candidate' then exists (
              select from import_candidates c where c.org_id = a.org_id and c.id = a.subject_id::uuid
                and source_is_visible(c.org_id, c.source_document_id, null)
                and promise_is_visible(c.org_id, c.resulting_promise_id, null)
            )
            when 'approval' then exists (
              select from approvals r where r.org_id = a.org_id and r.id = a.subject_id::uuid
                and promise_is_visible(r.org_id, r.promise_id, null)
                and finding_is_visible(r.org_id, r.finding_id, null)
            )
            else true
          end
        order by a.seq limit 500`, [human.orgId, after, through])).rows;
    }, true);
    if (!rows.length) break;
    for (const row of rows) {
      const { org_id, actor_kind, actor_id, subject_kind, subject_id, action, at, data } = JSON.parse(row.canonical);
      const event: Record<string, unknown> = {
        ...row, orgId: org_id, actorKind: actor_kind, actorId: actor_id, subjectKind: subject_kind, subjectId: subject_id,
        action, at, data,
      };
      if (format === "ndjson") {
        yield JSON.stringify(event) + "\n";
      } else {
        yield csvFields.map((field) => {
          const value = event[field];
          const cell = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "");
          const safe = /^[=+@\t\r-]/.test(cell) ? "'" + cell : cell;
          return '"' + safe.replaceAll('"', '""') + '"';
        }).join(",") + "\r\n";
      }
    }
    after = rows.at(-1)!.seq;
  }
}

export function registerAudit(app: FastifyInstance, pool: Pool, limiter: TokenLimiter) {
  const base = "/v1/orgs/:org/audit";
  app.get<{ Params: { org: string } }>(base, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const { human, through, format } = await transaction(pool, async (client) => {
      const human = await authenticateHuman(client, request, request.params.org, limiter);
      requireAdmin(human);
      const format = query.format ?? "ndjson";
      if (Object.keys(query).some((key) => key !== "format") || (format !== "ndjson" && format !== "csv")) {
        invalid("format must be ndjson or csv");
      }
      const { rows: [tail] } = await client.query<{ seq: string }>(
        "select coalesce(max(seq), 0) as seq from audit_events where org_id = $1", [human.orgId],
      );
      return { human, through: tail!.seq, format } as const;
    }, true);
    return reply.header("cache-control", "no-store")
      .type(format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8")
      .send(Readable.from(auditLines(pool, human, through, format)));
  });

  app.get<{ Params: { org: string } }>(`${base}/verify`, async (request, reply) => {
    return transaction(pool, async (client) => {
      const human = await authenticateHuman(client, request, request.params.org, limiter);
      requireAdmin(human);
      const { rows: [result] } = await client.query<{ valid: boolean }>(
        "select verify_audit_chain($1) as valid", [human.orgId],
      );
      return reply.header("cache-control", "no-store").send(result);
    }, true);
  });
}
