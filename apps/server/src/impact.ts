import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { ATTRIBUTE_NAME, requireOrgWide } from "./accounts.js";
import { invalid, Problem } from "./problem.js";
import type { WithOrg, WithProject } from "./server.js";
import { PROJECT_SLUG } from "./validation.js";

type Value = Record<string, string | number | boolean>;
type Proposed = Record<string, Value>;
type PublicCount = number | `<${number}`;

export function suppressCount(count: PublicCount, floor: number): PublicCount {
  if (typeof count === "number") return count < floor ? `<${floor}` : count;
  return floor > Number(count.slice(1)) ? `<${floor}` : count;
}
interface PromiseRevision {
  promise_id: string;
  promise_rev: number;
  id: string;
  value: Value | null;
  scope: Record<string, string> | null;
}

export type Impact =
  | { mode: "link-only"; url: string }
  | { mode: "counts"; promises: Array<{
    id: string;
    accounts: { inScope: PublicCount };
    conflicting: { count: PublicCount };
    warnings: string[];
  }> };

export function readPromiseIds(input: unknown, allowEmpty = false): string[] {
  if (!Array.isArray(input) || (!allowEmpty && input.length === 0) || input.length > 100
    || input.some((id) => typeof id !== "string" || !PROJECT_SLUG.test(id)) || new Set(input).size !== input.length) {
    invalid("Provide up to 100 distinct promise slugs");
  }
  return input as string[];
}

export async function promiseRevisions(client: PoolClient, orgId: string, ids: string[], project?: string) {
  const { rows } = await client.query<PromiseRevision>(
    `select p.id as promise_id, r.rev as promise_rev, p.slug as id, r.value, r.scope
     from unnest($2::text[]) with ordinality as requested(slug, pos)
     join promises p on p.org_id = $1 and p.slug = requested.slug and p.status = 'active'
     join promise_revisions r on r.org_id = p.org_id and r.promise_id = p.id and r.rev = p.current_rev
     where promise_is_visible(p.org_id, p.id, $3)
       and ($3::uuid is null or exists (select from promise_anchors a
         where a.org_id = p.org_id and a.promise_id = p.id and a.project_id = $3))
     order by requested.pos`, [orgId, ids, project ?? null]);
  if (rows.length !== ids.length) throw new Problem(404, "promise_not_found", "One or more promises were not found");
  return rows;
}

export async function projectImpactSettings(client: PoolClient, orgId: string, project: string) {
  const { rows } = await client.query<{ mode: Impact["mode"]; floor: number }>(
    "select impact_exposure as mode, impact_count_floor as floor from projects where org_id = $1 and id = $2", [orgId, project]);
  return rows[0] ?? { mode: "link-only", floor: 5 } as const;
}

export function impactLink(org: string, ids: string[]): Impact {
  return { mode: "link-only", url: `/v1/orgs/${org}/impact?promises=${ids.map(encodeURIComponent).join(",")}` };
}

export async function countImpact(
  client: PoolClient, orgId: string, records: PromiseRevision[], proposed: Proposed = {}, floor?: number,
): Promise<Impact> {
  if (!records.length) return { mode: "counts", promises: [] };
  const input = records.map((record) => ({
    id: record.id, promise_id: record.promise_id, scope: record.scope ?? {},
    value: { ...record.value, ...(Object.hasOwn(proposed, record.id) ? proposed[record.id] : {}) },
  }));
  const { rows } = await client.query<{ id: string; in_scope: string; conflicts: string; floor: number; missing_keys: string[] }>(
    `select p.id, counts.in_scope, counts.conflicts, coalesce($3::int, (
       select max(project.impact_count_floor) from promise_anchors anchor
       join projects project on project.org_id = anchor.org_id and project.id = anchor.project_id
       where anchor.org_id = $1 and anchor.promise_id = p.promise_id
     ), 5) as floor, array(
       select key from jsonb_object_keys(p.scope) as k(key)
       where not exists (select from accounts a where a.org_id = $1 and a.attributes ? key)
       order by key collate "C"
     ) as missing_keys
     from jsonb_to_recordset($2::jsonb) as p(id text, promise_id uuid, scope jsonb, value jsonb)
     cross join lateral (
       select count(*) as in_scope, count(*) filter (where exists (
         select from jsonb_each(p.value) as expected(key, value)
         where (coalesce(a.attributes->'contract_terms', '{}') || coalesce(contract.value, '{}')) -> expected.key
           <> expected.value
       )) as conflicts
       from accounts a
       left join promise_account_scope contract on contract.org_id = a.org_id
         and contract.promise_id = p.promise_id and contract.account_id = a.id and contract.kind = 'contract_term'
       where a.org_id = $1 and (
         a.attributes @> p.scope or exists (select from promise_account_scope s where s.org_id = a.org_id
           and s.promise_id = p.promise_id and s.account_id = a.id and s.kind = 'commitment')
       ) and not exists (select from promise_account_scope s where s.org_id = a.org_id
           and s.promise_id = p.promise_id and s.account_id = a.id and s.kind = 'exclusion')
     ) counts`, [orgId, JSON.stringify(input), floor ?? null]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return { mode: "counts", promises: records.map(({ id }) => {
    const row = byId.get(id)!;
    return {
      id,
      accounts: { inScope: suppressCount(Number(row.in_scope), row.floor) },
      conflicting: { count: suppressCount(Number(row.conflicts), row.floor) },
      warnings: row.missing_keys.map((key) => `scope key ${key} has no matching account attribute`),
    };
  }) };
}

function queryIds(query: unknown): string[] {
  const input = query as Record<string, unknown>;
  if (Object.keys(input).length !== 1 || typeof input.promises !== "string") {
    invalid("Specify promises once as a comma-separated list");
  }
  return readPromiseIds(input.promises.split(","));
}

function record(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function postInput(body: unknown): { ids: string[]; proposed: Proposed } {
  if (!record(body) || Object.keys(body).some((key) => !["promiseIds", "proposed"].includes(key))) {
    invalid("Impact body accepts promiseIds and optional proposed values");
  }
  const ids = readPromiseIds(body.promiseIds);
  const proposed = body.proposed === undefined ? {} : body.proposed;
  if (!record(proposed)) invalid("proposed must map promise ids to value objects");
  for (const [id, values] of Object.entries(proposed)) {
    if (!ids.includes(id) || !record(values) || Object.keys(values).length > 64
      || Object.entries(values).some(([key, value]) => !ATTRIBUTE_NAME.test(key)
        || !(typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
          || (typeof value === "string" && Buffer.byteLength(value) <= 512 && !/[\u0000\uD800-\uDFFF]/u.test(value))))) {
      invalid("proposed must map requested promise ids to bounded JSON scalar values");
    }
  }
  return { ids, proposed: proposed as Proposed };
}

async function meterPreview(client: PoolClient, orgId: string, tokenId: string, records: PromiseRevision[], proposed: Proposed) {
  const previewed = records.filter((record) => Object.hasOwn(proposed, record.id));
  for (const record of previewed) {
    if (Object.keys(proposed[record.id]!).some((key) => !Object.hasOwn(record.value ?? {}, key))) {
      invalid("proposed contains a key outside the promise value");
    }
  }
  if (!previewed.length) return;
  const { rows: [budget] } = await client.query<{ charged: number; retry_after: number }>(`
    with hour as (
      select date_trunc('hour', statement_timestamp(), 'UTC') as start_at
    ), charges as (
      insert into impact_preview_budget (org_id, token_id, promise_id, hour, used)
      select $1, $2, id, hour.start_at, 1 from unnest($3::uuid[]) as ids(id) cross join hour
      order by id
      on conflict (org_id, token_id, promise_id, hour) do update set used = impact_preview_budget.used + 1
      where impact_preview_budget.used < 20
      returning 1
    )
    select (select count(*)::int from charges) as charged,
      greatest(1, ceil(extract(epoch from hour.start_at + interval '1 hour' - statement_timestamp()))::int) as retry_after
    from hour`, [orgId, tokenId, previewed.map((record) => record.promise_id)]);
  if (budget!.charged < previewed.length) {
    throw new Problem(429, "impact_preview_limit", "Proposed impact query budget exceeded",
      { "retry-after": String(budget!.retry_after) });
  }
}

export function registerImpact(app: FastifyInstance, projectRoute: string, withOrg: WithOrg, withProject: WithProject): void {
  const orgRoute = "/v1/orgs/:org/impact";
  app.get<{ Params: { org: string; project: string } }>(`${projectRoute}/impact`, async (request, reply) => {
    const result = await withProject(request, ["impact:read"], async (client, token, project) => {
      const ids = queryIds(request.query);
      const { mode, floor } = await projectImpactSettings(client, token.org_id, project);
      if (mode === "link-only") return impactLink(request.params.org, ids);
      const revisions = await promiseRevisions(client, token.org_id, ids, project);
      return countImpact(client, token.org_id, revisions, {}, floor);
    });
    return reply.header("cache-control", "no-store").send(result);
  });
  app.get<{ Params: { org: string } }>(orgRoute, async (request, reply) => {
    const result = await withOrg(request, ["impact:read"], async (client, token) => {
      requireOrgWide(token);
      return countImpact(client, token.org_id, await promiseRevisions(client, token.org_id, queryIds(request.query)));
    });
    return reply.header("cache-control", "no-store").send(result);
  });
  app.post<{ Params: { org: string } }>(orgRoute, async (request, reply) => {
    const result = await withOrg(request, ["impact:read"], async (client, token) => {
      requireOrgWide(token);
      const { ids, proposed } = postInput(request.body);
      const revisions = await promiseRevisions(client, token.org_id, ids);
      await meterPreview(client, token.org_id, token.id, revisions, proposed);
      return countImpact(client, token.org_id, revisions, proposed);
    });
    return reply.header("cache-control", "no-store").send(result);
  });
}
