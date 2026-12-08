import type { Anchors, PromiseRecord } from "@getdivina/spec";
import type { PoolClient } from "pg";
import { setAuditActor } from "./audit.js";
import { sha256, type Token } from "./auth.js";
import { renderSection } from "./markdown.js";
import { Problem } from "./problem.js";
import { canReadPromiseSlugs } from "./source-visibility.js";
import type { Filters } from "./validation.js";

interface PromiseRow {
  slug: string;
  rev: number;
  promise: string;
  value: PromiseRecord["value"] | null;
  scope: PromiseRecord["scope"] | null;
  source: string;
  severity: PromiseRecord["severity"];
  owner: string | null;
  enforce: boolean;
  enforce_specified: boolean;
  origin: "web" | "repo" | "import" | "api";
  updated_at: Date;
  anchors: Anchors | null;
  anchors_confirmed: boolean;
  sources: { documentId: string; locator: string }[];
}

type HostedPromise = PromiseRecord & {
  meta: { rev: number; updatedAt: string; origin: PromiseRow["origin"]; sources: PromiseRow["sources"] };
};

// ACTIVE is the published, human-confirmed state. The presence of a project
// anchor revision establishes project membership, independently of its contents.
const visible = `
  from promises p
  join promise_revisions r on r.org_id = p.org_id and r.promise_id = p.id and r.rev = p.current_rev
  join lateral (
    select rev, anchors, confirmed, created_at
    from promise_anchors
    where org_id = p.org_id and project_id = $1 and promise_id = p.id
    order by rev desc limit 1
  ) a on true
  where p.status = 'active' and promise_is_visible(p.org_id, p.id, $1)`;

const details = `
  select p.slug, r.rev, r.promise, r.value, r.scope, r.source, r.severity, r.owner,
    r.enforce, r.enforce_specified, r.origin, a.anchors, a.confirmed as anchors_confirmed,
    greatest(r.created_at, a.created_at) as updated_at,
    coalesce((
      select jsonb_agg(jsonb_build_object('documentId', s.source_document_id, 'locator', s.locator)
        order by s.source_document_id, s.locator)
      from promise_sources s
      where s.org_id = p.org_id and s.promise_id = p.id and s.rev = r.rev
    ), '[]'::jsonb) as sources`;

function representation(row: PromiseRow): HostedPromise {
  const record: HostedPromise = {
    id: row.slug,
    promise: row.promise,
    source: row.source,
    severity: row.severity,
    meta: { rev: row.rev, updatedAt: row.updated_at.toISOString(), origin: row.origin, sources: row.sources },
  };
  if (row.value !== null) record.value = row.value;
  if (row.scope !== null) record.scope = row.scope;
  if (row.owner !== null) record.owner = row.owner;
  if (row.enforce_specified || row.enforce) record.enforce = row.enforce;
  if (row.anchors !== null) record.anchors = row.anchors;
  if (row.anchors_confirmed) record.anchors = { ...record.anchors, confirmed: true };
  return record;
}

export async function projectETag(client: PoolClient, project: string, filters: Filters, limit: number): Promise<string> {
  const result = await client.query<{ hash: string }>(`
    select encode(digest(coalesce(string_agg(
      p.slug || ':' || r.rev || ':' || a.rev, ',' order by p.slug collate "C"
    ), ''), 'sha256'), 'hex') as hash
    ${visible}`, [project]);
  // RemoteStore compares validators across pages, so the cursor is intentionally excluded.
  return etag(JSON.stringify([project, result.rows[0]!.hash, filters, limit]));
}

export function etag(value: string): string {
  return '"' + sha256(value).toString("hex") + '"';
}

export async function listPromises(
  client: PoolClient, project: string, filters: Filters = {}, after = "", take: number | null = null,
): Promise<HostedPromise[]> {
  const result = await client.query<PromiseRow>(`
    ${details} ${visible}
    and ($2::text is null or r.owner = $2)
    and ($3::text is null or r.severity = $3)
    and ($4::timestamptz is null or greatest(r.created_at, a.created_at) >= $4)
    and p.slug collate "C" > $5
    order by p.slug collate "C" limit $6`,
    [project, filters.owner, filters.severity, filters.updatedSince, after, take]);
  return result.rows.map(representation);
}

export async function getPromise(client: PoolClient, project: string, slug: string): Promise<HostedPromise> {
  const result = await client.query<PromiseRow>(`${details} ${visible} and p.slug = $2`, [project, slug]);
  const row = result.rows[0];
  if (!row) throw new Problem(404, "promise_not_found", "Active promise not found in this project");
  return representation(row);
}

async function requireWriteAccessToSharedPromise(client: PoolClient, token: Token, project: string, slug: string) {
  // Serialize the scope check with concurrent attachments, which take a foreign-key lock on the promise.
  const { rows: [promise] } = await client.query<{ id: string }>(`
    select p.id from promises p where p.org_id = $1 and p.slug = $2 and p.status = 'active'
      and exists (select from promise_anchors a where a.org_id = p.org_id and a.promise_id = p.id and a.project_id = $3)
    for update of p`, [token.org_id, slug, project]);
  if (!promise) throw new Problem(404, "promise_not_found", "Active promise not found in this project");
  const outsideScope = await client.query(`
    select from promise_anchors where org_id = $1 and promise_id = $2 and (project_id = any($3::uuid[])) is not true limit 1`,
  [token.org_id, promise.id, token.project_ids]);
  if (outsideScope.rowCount) {
    throw new Problem(403, "shared_promise_forbidden", "Revising this promise requires access to all of its projects");
  }
}

export async function writePromise(
  client: PoolClient, token: Token, project: string, record: PromiseRecord,
  create: boolean, idempotencyKey?: string, origin: PromiseRow["origin"] = "api",
): Promise<HostedPromise> {
  const requestHash = sha256(renderSection(record));
  if (idempotencyKey !== undefined) {
    const key = [token.org_id, project, token.id, idempotencyKey];
    const result = await client.query(`
      insert into idempotency_keys (org_id, project_id, token_id, key, request_hash)
      values ($1, $2, $3, $4, $5) on conflict (project_id, token_id, key) do nothing`, [...key, requestHash]);
    if (!result.rowCount) {
      const { rows: [previous] } = await client.query<{ request_hash: Buffer; response: HostedPromise }>(
        `select request_hash, response from idempotency_keys
        where org_id = $1 and project_id = $2 and token_id = $3 and key = $4`, key);
      if (!previous?.request_hash.equals(requestHash)) {
        throw new Problem(409, "idempotency_conflict", "Idempotency-Key was used with a different promise");
      }
      if (!await canReadPromiseSlugs(client, project, [record.id])) {
        throw new Problem(404, "promise_not_found", "Active promise not found in this project");
      }
      return previous.response;
    }
  }

  const actor = `token:${token.id}`;
  if (!create && token.project_ids !== null) await requireWriteAccessToSharedPromise(client, token, project, record.id);
  await setAuditActor(client, actor);
  if (create) await client.query("select pg_advisory_xact_lock(184303, hashtext($1))", [project]);
  const query = create
    ? `insert into promises (org_id, slug) values ($1, $2)
       on conflict (org_id, slug) do nothing returning id, current_rev`
    : `update promises p set current_rev = p.current_rev + 1
       where p.org_id = $1 and p.slug = $2 and p.status = 'active'
         and promise_is_visible(p.org_id, p.id, $3)
         and exists (select from promise_anchors a where a.org_id = p.org_id and a.promise_id = p.id and a.project_id = $3)
       returning p.id, p.current_rev`;
  const { rows: [identity] } = await client.query<{ id: string; current_rev: number }>(
    query, create ? [token.org_id, record.id] : [token.org_id, record.id, project],
  );
  if (!identity) {
    if (create) {
      const visible = (await client.query(`
        select 1 from promises p
        where p.org_id = $1 and p.slug = $2 and (
          ($3::uuid[] is null and promise_is_visible(p.org_id, p.id, $4))
          or (p.status = 'active' and exists (
            select from promise_anchors a where a.org_id = p.org_id and a.promise_id = p.id
              and ($3::uuid[] is null or a.project_id = any($3))
              and promise_is_visible(p.org_id, p.id, a.project_id)
          ))
        ) limit 1`, [token.org_id, record.id, token.project_ids, project])).rowCount;
      if (visible) throw new Problem(409, "promise_exists", "A promise with this id already exists in the organization");
    }
    throw new Problem(404, "promise_not_found", "Active promise not found in this project");
  }
  if (create) {
    const { rows: [capacity] } = await client.query<{ full: boolean }>(`
      select count(distinct a.promise_id) >= p.promise_limit as full
      from projects p left join promise_anchors a on a.org_id = p.org_id and a.project_id = p.id
      where p.org_id = $1 and p.id = $2 group by p.promise_limit`, [token.org_id, project]);
    if (capacity?.full) throw new Problem(409, "project_promise_limit", "Project promise limit reached");
  }
  await client.query(`
    insert into promise_revisions
      (org_id, promise_id, rev, promise, value, scope, source, severity, enforce, enforce_specified,
       owner, origin, content_hash, created_by, created_at)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $14, $12, $13, statement_timestamp())`,
    [token.org_id, identity.id, identity.current_rev, record.promise,
      record.value ?? null, record.scope ?? null, record.source, record.severity,
      record.enforce ?? false, record.enforce !== undefined, record.owner ?? null, requestHash, actor, origin]);
  await client.query(`
    insert into promise_anchors (org_id, promise_id, project_id, rev, anchors, confirmed, confirmed_by, created_at)
    select $1, $2, $3, coalesce(max(rev), 0) + 1, $4, $5, $6, statement_timestamp()
    from promise_anchors where org_id = $1 and promise_id = $2 and project_id = $3`,
    [token.org_id, identity.id, project, JSON.stringify(record.anchors ?? null),
      record.anchors?.confirmed ?? false, record.anchors?.confirmed ? actor : null]);

  const response = await getPromise(client, project, record.id);
  if (idempotencyKey !== undefined) {
    await client.query(`update idempotency_keys set response = $5
      where org_id = $1 and project_id = $2 and token_id = $3 and key = $4`,
      [token.org_id, project, token.id, idempotencyKey, response]);
  }
  return response;
}
