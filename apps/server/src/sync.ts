import { isDeepStrictEqual } from "node:util";
import { parsePromisesMarkdown, type Anchors, type PromiseRecord } from "@getdivina/spec";
import { setAuditActor } from "./audit.js";
import { createApproval } from "./approval-request.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { sha256, type Access, type Scope, type Token } from "./auth.js";
import { renderSection } from "./markdown.js";
import { invalid, Problem } from "./problem.js";
import { getPromise, listPromises } from "./promises.js";
import { canReadPromiseSlugs } from "./source-visibility.js";
import { readRecord, rejectLongWhitespace } from "./validation.js";

export const baseHashHeader = "x-divina-base-hash";
export const anchorRevisionHeader = "x-divina-anchor-revision";
const businessFields = ["promise", "value", "scope", "source", "severity", "enforce", "owner"] as const;
const invalidText = /[\u0000\uD800-\uDFFF]/u;
type Field = (typeof businessFields)[number];
type HostedPromise = Awaited<ReturnType<typeof getPromise>>;
type Snapshot = [string, { rev: number; fields: Record<Field, string> }][];
type FieldChanges = Partial<Record<Field, { server: PromiseRecord[Field] | null; repo: PromiseRecord[Field] | null }>>;
type ImportItem =
  | { id: string; status: "unknown" }
  | { id: string; status: "unchanged" | "updated"; anchorRevision: number }
  | { id: string; status: "conflict"; anchorRevision: number; anchorsUpdated: boolean; fields: FieldChanges; approvalId: string };
type RouteParams = { org: string; project: string; id?: string };
type WithProject = <T>(
  request: FastifyRequest<{ Params: RouteParams }>, scopes: readonly (Scope | readonly Scope[])[],
  work: (client: PoolClient, token: Token, project: string) => Promise<T>,
  readOnly?: boolean, access?: Access,
) => Promise<T>;

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item);
}

function hash(value: unknown): string {
  return sha256(canonical(value)).toString("hex");
}

function fieldHashes(record: PromiseRecord): Record<Field, string> {
  return Object.fromEntries(businessFields.map((field) => [field, hash(record[field] ?? null)])) as Record<Field, string>;
}

function businessSnapshot(records: HostedPromise[]): Snapshot {
  return records.map((record) => [record.id, { rev: record.meta.rev, fields: fieldHashes(record) }]);
}

// Baselines live in the dedicated sync_baselines store (migration 0080). Each
// promise entry is content-addressed per project, so a baseline that differs by
// one promise adds one entry and N membership keys instead of a full snapshot.
// Baselines are shared across tokens in the same tenant and project. Writes batch entries;
// lookup reads the entire baseline in one statement for a consistent snapshot.
export const baselineChunk = 500;

// Must match the digest expression in migrations/0080_sync_baselines.sql.
function entryHash([id, { rev, fields }]: Snapshot[number]): Buffer {
  return sha256(`${id}\n${rev}\n${businessFields.map((field) => fields[field]).join(",")}`);
}

async function rememberBase(client: PoolClient, token: Token, project: string, snapshot: Snapshot): Promise<void> {
  const baseHash = hash([project, snapshot]);
  await client.query("select pg_advisory_xact_lock(184304, hashtext($1))", [baseHash]);
  // Shared with exports; maintenance skips entry cleanup while one is writing.
  await client.query("select pg_advisory_xact_lock_shared(184306, 0)");
  const created = await client.query(`
    insert into sync_baselines (org_id, project_id, base_hash, entry_count, created_at)
    values ($1, $2, $3, $4, coalesce((
      select min(created_at) from idempotency_keys where org_id = $1 and project_id = $2
        and key = ' sync-base:' || $3 and key like ' sync-base:%' and jsonb_typeof(response) = 'array'
    ), statement_timestamp())) on conflict do nothing`,
    [token.org_id, project, baseHash, snapshot.length]);
  if (!created.rowCount) return; // keep the original capture time
  for (let start = 0; start < snapshot.length; start += baselineChunk) {
    const chunk = snapshot.slice(start, start + baselineChunk);
    const hashes = chunk.map(entryHash);
    await client.query(`
      insert into sync_baseline_entries (org_id, project_id, entry_hash, promise_id, rev, fields)
      select $1, $2, h, i, r, f::jsonb from unnest($3::bytea[], $4::text[], $5::int[], $6::text[]) x(h, i, r, f)
      on conflict do nothing`,
      [token.org_id, project, hashes, chunk.map(([id]) => id), chunk.map(([, { rev }]) => rev),
        chunk.map(([, { fields }]) => JSON.stringify(fields))]);
    await client.query(`
      insert into sync_baseline_members (org_id, project_id, base_hash, entry_hash)
      select $1, $2, $3, h from unnest($4::bytea[]) x(h) on conflict do nothing`,
      [token.org_id, project, baseHash, hashes]);
  }
}

export function prepareExport(project: string, records: HostedPromise[]) {
  const snapshot = businessSnapshot(records);
  const baseHash = hash([project, snapshot]);
  function markdown(): string {
    const sections = records.map((record, i) => {
      const marker = `<!-- divina:sync rev=${record.meta.rev} base=${hash(snapshot[i]![1].fields).slice(0, 12)} -->`;
      return renderSection(record).replace("\n", `\n${marker}\n`);
    });
    return ["# Promises", ...sections].join("\n\n") + "\n";
  }
  return { baseHash, snapshot, markdown, remember: (client: PoolClient, token: Token) => rememberBase(client, token, project, snapshot) };
}

async function readBase(client: PoolClient, token: Token, project: string, baseHash: string): Promise<Snapshot | undefined> {
  // A single statement sees the header and members before or after pruning.
  // The left joins distinguish an empty baseline from an unknown hash.
  const { rows } = await client.query<
    { promise_id: string; rev: number; fields: Record<Field, string> } | { promise_id: null; rev: null; fields: null }
  >(`
    select e.promise_id, e.rev, e.fields from sync_baselines b
    left join sync_baseline_members m using (org_id, project_id, base_hash)
    left join sync_baseline_entries e using (org_id, project_id, entry_hash)
    where b.org_id = $1 and b.project_id = $2 and b.base_hash = $3`,
    [token.org_id, project, baseHash]);
  if (rows.length) {
    const snapshot: Snapshot = rows.flatMap(({ promise_id, rev, fields }) =>
      promise_id === null ? [] : [[promise_id, { rev, fields }]]);
    return await canReadPromiseSlugs(client, project, snapshot.map(([id]) => id)) ? snapshot : undefined;
  }
  // A baseline written to the replay ledger by a server older than migration 0080.
  const { rows: [legacy] } = await client.query<{ response: Snapshot }>(`
    select response from idempotency_keys where org_id = $1 and project_id = $2
    and key = $3 and key like ' sync-base:%' and jsonb_typeof(response) = 'array'
    order by created_at limit 1`,
    [token.org_id, project, ` sync-base:${baseHash}`]);
  if (legacy && await canReadPromiseSlugs(client, project, legacy.response.map(([id]) => id))) return legacy.response;
}

function changedSince(base: Map<string, Snapshot[number][1]>, current: Snapshot): string[] {
  const now = new Map(current);
  return [...new Set([...base.keys(), ...now.keys()])].sort()
    .filter((id) => !isDeepStrictEqual(base.get(id), now.get(id)));
}

function readObject(input: unknown, fields: string[]): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) invalid("Expected a JSON object");
  for (const field of Object.keys(input)) {
    if (!fields.includes(field)) invalid(`Unknown request field "${field}"`);
  }
  return input as Record<string, unknown>;
}

function readMarkdown(markdown: string): PromiseRecord[] {
  const badCharacter = invalidText.exec(markdown);
  if (badCharacter) {
    const line = markdown.slice(0, badCharacter.index).split("\n").length;
    throw new Problem(400, "invalid_promises_markdown", `PROMISES.md:${line}: Invalid character`);
  }
  const spaced = rejectLongWhitespace(markdown);
  if (spaced) {
    throw new Problem(400, "invalid_promises_markdown", `PROMISES.md:${spaced}: 256 or more consecutive whitespace characters`);
  }
  const { promises, errors } = parsePromisesMarkdown(markdown);
  if (errors.length) {
    const detail = errors.sort((a, b) => a.line - b.line).map(({ line, message }) => `PROMISES.md:${line}: ${message}`).join("\n");
    throw new Problem(400, "invalid_promises_markdown", detail);
  }
  const lines = new Map<string, number>();
  markdown.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, "")).split(/\r?\n/).forEach((line, index) => {
    const heading = /^##(?!#)\s+(.*?)\s*$/.exec(line);
    if (heading) lines.set(heading[1]!.replaceAll("`", ""), index + 1);
  });
  return promises.map((record) => {
    try {
      return readRecord(record);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      throw new Problem(400, "invalid_promises_markdown", `PROMISES.md:${lines.get(record.id)}: ${error.message}`);
    }
  });
}

function readProvenance({ repoSha, confirmedBy }: Record<string, unknown>) {
  if (repoSha !== undefined && (typeof repoSha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(repoSha))) {
    invalid("repoSha must be a full hexadecimal Git commit SHA");
  }
  if (confirmedBy !== undefined && (typeof confirmedBy !== "string" || !confirmedBy.trim()
    || confirmedBy.length > 256 || invalidText.test(confirmedBy) || /[\r\n]/.test(confirmedBy))) {
    invalid("confirmedBy must be a single line of 1 to 256 characters");
  }
  return { repoSha: repoSha?.toLowerCase(), confirmedBy };
}

function readImport(input: unknown, rawMarkdown: boolean, header: unknown) {
  const body: Record<string, unknown> = rawMarkdown
    ? { markdown: input, baseHash: header }
    : readObject(input, ["baseHash", "markdown", "promises", "repoSha", "confirmedBy"]);
  const baseHash = body.baseHash ?? null;
  if (baseHash !== null && (typeof baseHash !== "string" || !/^[a-f0-9]{64}$/.test(baseHash))) {
    invalid("baseHash must be a 64-character lowercase SHA-256 hash");
  }
  if ((typeof body.markdown === "string" && body.promises !== undefined)
    || (body.markdown !== undefined && typeof body.markdown !== "string")
    || (body.markdown === undefined && !Array.isArray(body.promises))) {
    invalid("Provide either Markdown or a promises array");
  }
  const records = typeof body.markdown === "string"
    ? readMarkdown(body.markdown)
    : (body.promises as unknown[]).map(readRecord);
  const ids = new Set<string>();
  for (const record of records) {
    if (ids.has(record.id)) invalid(`Duplicate promise id "${record.id}"`);
    ids.add(record.id);
  }
  return { records, baseHash, ...readProvenance(body) };
}

async function idempotent<T>(
  client: PoolClient, token: Token, project: string, key: unknown, request: unknown, work: () => Promise<T>,
  authorizeReplay: (response: T) => Promise<void>,
): Promise<T> {
  if (key === undefined) return work();
  if (typeof key !== "string" || !/^[!-~]{1,128}$/.test(key)) {
    invalid("Idempotency-Key must have 1 to 128 visible ASCII characters");
  }
  const identity = [token.org_id, project, token.id, key];
  const digest = sha256(canonical(request));
  const inserted = await client.query(`
    insert into idempotency_keys (org_id, project_id, token_id, key, request_hash)
    values ($1, $2, $3, $4, $5) on conflict (project_id, token_id, key) do nothing`, [...identity, digest]);
  if (!inserted.rowCount) {
    const { rows: [previous] } = await client.query<{ request_hash: Buffer; response: T }>(`
      select request_hash, response from idempotency_keys
      where org_id = $1 and project_id = $2 and token_id = $3 and key = $4`, identity);
    if (!previous?.request_hash.equals(digest)) {
      throw new Problem(409, "idempotency_conflict", "Idempotency-Key was used with a different request");
    }
    await authorizeReplay(previous.response);
    return previous.response;
  }
  const result = await work();
  await client.query(`update idempotency_keys set response = $5
    where org_id = $1 and project_id = $2 and token_id = $3 and key = $4`, [...identity, result]);
  return result;
}

interface AnchorRow {
  id: string;
  slug: string;
  rev: number;
}

async function activeAnchors(client: PoolClient, project: string, ids: string[]): Promise<AnchorRow[]> {
  const { rows } = await client.query<AnchorRow>(`
    select p.id, p.slug, a.rev
    from promises p
    join lateral (
      select rev from promise_anchors
      where org_id = p.org_id and promise_id = p.id and project_id = $1
      order by rev desc limit 1
    ) a on true
    where p.status = 'active' and p.slug = any($2::text[]) and promise_is_visible(p.org_id, p.id, $1)`, [project, ids]);
  return rows;
}

export async function anchorRevision(client: PoolClient, project: string, id: string): Promise<number> {
  const [anchor] = await activeAnchors(client, project, [id]);
  if (!anchor) throw new Problem(404, "promise_not_found", "Active promise not found in this project");
  return anchor.rev;
}

async function lockAnchors(client: PoolClient, project: string, ids: string[]): Promise<Map<string, AnchorRow>> {
  // M1 admin updates lock the same promise row. Lock in slug order for imports,
  // then read anchor revisions in a fresh statement after any prior writer commits.
  const { rows } = await client.query<{ slug: string }>(`
    select p.slug from promises p
    where p.status = 'active' and p.slug = any($2::text[])
    and promise_is_visible(p.org_id, p.id, $1)
    and exists (select from promise_anchors a where a.org_id = p.org_id and a.promise_id = p.id and a.project_id = $1)
    order by p.slug collate "C" for no key update`, [project, ids]);
  return new Map((await activeAnchors(client, project, rows.map(({ slug }) => slug))).map((row) => [row.slug, row]));
}

type Provenance = ReturnType<typeof readProvenance>;

async function addAnchorRevision(
  client: PoolClient, token: Token, project: string, anchor: AnchorRow, anchors: Anchors | undefined, provenance: Provenance,
): Promise<number> {
  const revision = anchor.rev + 1;
  const actor = token.actor;
  const confirmed = anchors?.confirmed ?? false;
  const confirmedBy = confirmed ? provenance.confirmedBy ?? actor : null;
  const repoSha = provenance.repoSha ?? null;
  await setAuditActor(client, actor);
  await client.query(`
    insert into promise_anchors (org_id, promise_id, project_id, rev, anchors, confirmed, confirmed_by, repo_sha, created_at)
    values ($1, $2, $3, $4, $5, $6, $7, $8, statement_timestamp())`,
    [token.org_id, anchor.id, project, revision, JSON.stringify(anchors ?? null), confirmed, confirmedBy, repoSha]);
  if (confirmed) {
    await auditConfirmation(client, token, anchor.id, { projectId: project, revision, confirmedBy, repoSha });
  }
  return revision;
}

async function auditConfirmation(client: PoolClient, token: Token, promise: string, data: object): Promise<void> {
  // Audit writers serialize the previous-hash lookup per organization.
  await client.query("select pg_advisory_xact_lock(184302, hashtext($1))", [token.org_id]);
  await client.query(`
    with event as (
      select $1::uuid as org_id, nextval('audit_events_seq_seq') as seq,
        date_trunc('milliseconds', statement_timestamp()) as at,
        $5::text as actor_kind, $2::text as actor_id, 'anchors.confirmed'::text as action,
        'promise'::text as subject_kind, $3::text as subject_id, $4::jsonb as data
    ), previous as (
      select (select hash from audit_events where org_id = $1 order by seq desc limit 1) as hash
    )
    insert into audit_events (org_id, seq, at, actor_kind, actor_id, action, subject_kind, subject_id, data, prev_hash, hash)
    overriding system value
    select event.*, previous.hash, digest(coalesce(previous.hash, ''::bytea) ||
      convert_to((to_jsonb(event) || jsonb_build_object(
        'at', to_char(event.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ))::text, 'UTF8'), 'sha256')
    from event cross join previous`, [token.org_id, token.id, promise, data, token.actor.split(":")[0]]);
}

function repoEdits(repo: PromiseRecord, server: HostedPromise, base?: Record<Field, string>): FieldChanges {
  const changes: FieldChanges = {};
  for (const field of businessFields) {
    const value = repo[field] ?? null;
    const current = server[field] ?? null;
    if (!isDeepStrictEqual(value, current) && (!base || base[field] !== hash(value))) {
      changes[field] = { server: current, repo: value };
    }
  }
  return changes;
}

async function recordConflict(
  client: PoolClient, token: Token, project: string, promise: string, record: HostedPromise, fields: FieldChanges,
): Promise<string> {
  const proposedChange = Object.fromEntries(Object.entries(fields).map(([field, change]) => [field, change.repo]));
  const { rows: [existing] } = await client.query<{ id: string }>(`
    select id from approvals where org_id = $1 and project_id = $2 and promise_id = $3 and promise_rev = $4
      and kind = 'repo_edit' and status = 'pending' and expires_at > statement_timestamp()
      and proposed_change = $5 and requested_by = $6 and finding_is_visible(org_id, finding_id, $2)
      order by requested_at limit 1`,
  [token.org_id, project, promise, record.meta.rev, proposedChange, token.actor]);
  if (existing) return existing.id;
  return createApproval(client, token, project, promise, record, {
    kind: "repo_edit", findingId: null, prUrl: null, proposedChange,
    summary: `Repository proposes changes to ${Object.keys(fields).join(", ")}`,
  });
}

async function importPromises(client: PoolClient, token: Token, project: string, input: ReturnType<typeof readImport>) {
  const anchors = await lockAnchors(client, project, input.records.map(({ id }) => id));
  const current = await listPromises(client, project);
  const records = new Map(current.map((record) => [record.id, record]));
  const snapshot = businessSnapshot(current);
  const baseHash = hash([project, snapshot]);
  const stale = input.baseHash !== null && input.baseHash !== baseHash;
  const previous = stale ? await readBase(client, token, project, input.baseHash!) : snapshot;
  if (!previous) {
    throw new Problem(409, "unknown_base_hash", "Base hash is unknown for this project. Export the current promises before retrying.", {
      [baseHashHeader]: baseHash,
    });
  }
  const base = new Map(previous);
  const items: ImportItem[] = [];
  for (const record of input.records) {
    const anchor = anchors.get(record.id);
    const server = records.get(record.id);
    if (!anchor || !server) {
      items.push({ id: record.id, status: "unknown" });
      continue;
    }
    const anchorsUpdated = !isDeepStrictEqual(record.anchors, server.anchors);
    const anchorRevision = anchorsUpdated
      ? await addAnchorRevision(client, token, project, anchor, record.anchors, input)
      : anchor.rev;
    const fields = repoEdits(record, server, base.get(record.id)?.fields);
    if (Object.keys(fields).length) {
      const approvalId = await recordConflict(client, token, project, anchor.id, server, fields);
      items.push({ id: record.id, status: "conflict", anchorRevision, anchorsUpdated, fields, approvalId });
    } else {
      items.push({ id: record.id, status: anchorsUpdated ? "updated" : "unchanged", anchorRevision });
    }
  }
  await rememberBase(client, token, project, snapshot);
  const status = (["conflict", "updated", "unknown"] as const).find((candidate) =>
    items.some((item) => item.status === candidate)) ?? "unchanged";
  return { status, baseHash, stale, changedOnServer: stale ? changedSince(base, snapshot) : [], items };
}

function readAnchorPrecondition(header: string | undefined): number {
  if (header === undefined) throw new Problem(428, "anchor_revision_required", "If-Match must contain the current anchor revision");
  const match = /^"([1-9][0-9]{0,9})"$/.exec(header);
  if (!match || Number(match[1]) > 2_147_483_647) invalid('If-Match must be a quoted positive anchor revision, for example "1"');
  return Number(match[1]);
}

async function replaceAnchors(client: PoolClient, token: Token, project: string, id: string, match: number, body: Record<string, unknown>) {
  const anchor = (await lockAnchors(client, project, [id])).get(id);
  if (!anchor) throw new Problem(404, "promise_not_found", "Active promise not found in this project");
  if (anchor.rev !== match) {
    throw new Problem(412, "anchor_revision_mismatch", "Anchor revision has changed", { etag: `"${anchor.rev}"` });
  }
  if (!Object.hasOwn(body, "anchors")) invalid("anchors is required");
  const { meta: _meta, ...record } = await getPromise(client, project, id);
  const anchors = readRecord({ ...record, anchors: body.anchors ?? undefined }).anchors;
  const provenance = readProvenance(body);
  const revision = isDeepStrictEqual(anchors, record.anchors)
    ? anchor.rev
    : await addAnchorRevision(client, token, project, anchor, anchors, provenance);
  return { id, anchors: anchors ?? null, revision };
}

export async function registerSyncRoutes(app: FastifyInstance, projectRoute: string, withProject: WithProject) {
  app.addContentTypeParser("text/markdown", { parseAs: "string" }, (_request, body, done) => done(null, body));
  app.post<{ Params: RouteParams }>(`${projectRoute}/sync/import`, async (request, reply) => {
    const body = await withProject(request, ["sync:write"], (client, token, project) => {
      const rawMarkdown = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === "text/markdown";
      const input = readImport(request.body, rawMarkdown, request.headers[baseHashHeader]);
      return idempotent(client, token, project, request.headers["idempotency-key"], ["sync/import", input],
        () => importPromises(client, token, project, input), async (response) => {
          if (!await readBase(client, token, project, response.baseHash) ||
            !await canReadPromiseSlugs(client, project, [
              ...response.changedOnServer,
              ...response.items.filter(({ status }) => status !== "unknown").map(({ id }) => id),
            ])) {
            throw new Problem(404, "sync_result_not_found", "Sync result not found in this project");
          }
        });
    });
    return reply.header("cache-control", "no-store").header(baseHashHeader, body.baseHash).send(body);
  });
  app.put<{ Params: RouteParams }>(`${projectRoute}/promises/:id/anchors`, async (request, reply) => {
    // The CI/sync machine path keeps `sync:write`. An operator edit needs a human session (F-05).
    const access: Access = { human: ["admin", "editor"], token: true };
    const result = await withProject(request, ["sync:write"], (client, token, project) => {
      const id = request.params.id!;
      const revision = readAnchorPrecondition(request.headers["if-match"]);
      const body = readObject(request.body, ["anchors", "repoSha", "confirmedBy"]);
      return idempotent(client, token, project, request.headers["idempotency-key"], ["promises/anchors", id, revision, body],
        () => replaceAnchors(client, token, project, id, revision, body), async () => {
          if (!await canReadPromiseSlugs(client, project, [id])) {
            throw new Problem(404, "promise_not_found", "Active promise not found in this project");
          }
        });
    }, undefined, access);
    return reply.header("cache-control", "no-store").header("etag", `"${result.revision}"`).send(result);
  });
}
