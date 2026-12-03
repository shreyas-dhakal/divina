import type { PromiseRecord } from "@divina/spec";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { authenticateHuman, registerAudit, requireAdmin, setAuditActor, UUID, type Human } from "./audit.js";
import { sha256, type Token, type TokenLimiter } from "./auth.js";
import { setTenant, transaction } from "./db.js";
import { renderSection } from "./markdown.js";
import { deliverNextWebhook, WebhookNotifier, webhookTarget, type Notifier } from "./notify.js";
import { invalid, Problem } from "./problem.js";
import { getPromise } from "./promises.js";
import type { WithOrg } from "./server.js";
import { PROJECT_SLUG, readRecord } from "./validation.js";
import { openWebhookSecret, sealWebhookSecret, webhookEncryptionKey } from "./webhook-secrets.js";

const base = "/v1/orgs/:org/approvals";
const routing = "/v1/orgs/:org/projects/:project/approval-routing";
const states = ["pending", "approved", "rejected", "withdrawn", "expired"] as const;
const businessFields = ["promise", "value", "scope", "severity", "enforce", "owner"];
const untrustedControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\uD800-\uDFFF]/u;
type State = typeof states[number];
type Outcome = "approve" | "reject" | "exception";
type Params = { org: string; project?: string; id?: string };
type Request = FastifyRequest<{ Params: Params }>;
type Project = { id: string; repo_url: string | null };
type OwnerRoute = {
  owner: string; group_id: string | null; required_decisions: number; webhook_url: string | null;
};
type Approval = {
  id: string; org_id: string; project_id: string; project_slug: string; promise_id: string; promise_slug: string;
  promise_rev: number; pr_url: string; summary: string; source_citation: string; impact_counts: unknown;
  proposed_change: Record<string, unknown> | null; kind: "promise_change" | "exception";
  routed_group_id: string | null; route_owner: string | null; required_decisions: number;
  status: State; pending: boolean; expired: boolean; requested_by: string; requester_user_id: string | null;
  requested_at: Date; expires_at: Date; resolved_at: Date | null; decider_role: Human["role"] | null;
  outcome: Outcome | null; exception_expires_at: Date | null; exception_active: boolean;
};

const notFound = () => new Problem(404, "approval_not_found", "Approval not found");
const forbidden = () => new Problem(403, "approver_forbidden", "Session cannot decide this approval");
const closed = () => new Problem(409, "approval_closed", "Approval is no longer pending");

function object(input: unknown, keys: string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("A JSON object is required");
  const data = input as Record<string, unknown>;
  if (Object.keys(data).some((key) => !keys.includes(key))) invalid("Request contains an unknown field");
  return data;
}

function bounded(input: unknown, name: string, max: number): string {
  if (typeof input !== "string" || !input.trim() || input.length > max || untrustedControls.test(input)) {
    invalid(`${name} must contain 1 to ${max} characters`);
  }
  return input;
}

function uuid(input: unknown, name: string): string {
  if (typeof input !== "string" || !UUID.test(input)) invalid(`${name} must be a UUID`);
  return input.toLowerCase();
}

function slug(input: unknown, name: string): string {
  if (typeof input !== "string" || !PROJECT_SLUG.test(input)) invalid(`${name} must be a valid slug`);
  return input;
}

function prLink(input: unknown): string {
  const value = bounded(input, "prUrl", 2048);
  try {
    const url = new URL(value);
    if (/^https:\/\//i.test(value) && !/[\\?#\s]/.test(value) && url.hostname && !url.username && !url.password && url.pathname !== "/") {
      return url.href.replace(/\/$/, "");
    }
  } catch {
    // The common error keeps arbitrary URL input out of the response.
  }
  return invalid("prUrl must be an HTTPS link without credentials, a query or a fragment");
}

function prReference(link: string, repoUrl: string | null): string | null {
  const url = new URL(link);
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url.pathname);
  if (!match) return null;
  const path = `/${match[1]}/${match[2]}`;
  try {
    if (repoUrl) {
      const repo = new URL(repoUrl);
      if (url.origin !== repo.origin || path !== repo.pathname.replace(/\/$/, "").replace(/\.git$/, "")) return null;
    } else if (url.host !== "github.com") return null;
  } catch {
    return null;
  }
  return `${match[1]}/${match[2]}#${match[3]}`;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonical(record[key])]));
  }
  return value;
}

async function idempotent<T>(
  client: PoolClient, request: Request, orgId: string, actor: string, operation: string, input: unknown, work: () => Promise<T>,
): Promise<T> {
  const key = request.headers["idempotency-key"];
  if (key === undefined) return work();
  if (typeof key !== "string" || !/^[!-~]{1,128}$/.test(key)) invalid("Idempotency-Key must have 1 to 128 visible ASCII characters");
  const fields = [orgId, actor, operation, key];
  const hash = sha256(JSON.stringify(canonical(input)));
  const created = await client.query(`
    insert into approval_idempotency_keys (org_id, actor, operation, key, request_hash)
    values ($1, $2, $3, $4, $5) on conflict do nothing`, [...fields, hash]);
  if (!created.rowCount) {
    const { rows: [previous] } = await client.query<{ request_hash: Buffer; response: T }>(`
      select request_hash, response from approval_idempotency_keys
      where org_id = $1 and actor = $2 and operation = $3 and key = $4`, fields);
    if (!previous?.request_hash.equals(hash)) {
      throw new Problem(409, "idempotency_conflict", "Idempotency-Key was used with a different request");
    }
    return previous.response;
  }
  const response = await work();
  await client.query(`
    update approval_idempotency_keys set response = $5 where org_id = $1 and actor = $2 and operation = $3 and key = $4`,
  [...fields, JSON.stringify(response)]);
  return response;
}

async function findProject(client: PoolClient, orgId: string, projectSlug: string | null, allowed: string[] | null = null) {
  const { rows: [project] } = await client.query<Project>(`
    select id, repo_url from projects where org_id = $1
    and ($2::text is null or slug = $2) and ($3::uuid[] is null or id = any($3))`, [orgId, projectSlug, allowed]);
  if (!project && allowed) throw new Problem(403, "project_forbidden", "Bearer token cannot access this project");
  if (!project) throw new Problem(404, "project_not_found", "Project not found");
  return project;
}

const approvalSelect = `select a.*, p.slug as promise_slug, j.slug as project_slug,
    a.status = 'pending' and a.expires_at > statement_timestamp() as pending,
    (a.status = 'pending' and a.expires_at <= statement_timestamp()) or
    (a.status = 'approved' and a.outcome = 'exception' and a.exception_expires_at <= statement_timestamp()) as expired,
    coalesce(a.status = 'approved' and a.outcome = 'exception' and a.exception_expires_at > statement_timestamp(), false) as exception_active
  from approvals a join promises p on p.org_id = a.org_id and p.id = a.promise_id
  join projects j on j.org_id = a.org_id and j.id = a.project_id`;

async function getApproval(client: PoolClient, orgId: string, id: string, projects: string[] | null = null, lock = false) {
  const { rows: [found] } = await client.query<Approval>(`
    ${approvalSelect} where a.org_id = $1 and a.id = $2 and a.kind in ('promise_change', 'exception')
    and ($3::uuid[] is null or a.project_id = any($3)) ${lock ? "for update of a" : ""}`, [orgId, id, projects]);
  if (!found) throw notFound();
  return found;
}

function status(approval: Approval) {
  return {
    id: approval.id,
    state: approval.expired ? "expired" : approval.status,
    routedRole: approval.routed_group_id ? "approver" : "admin",
    decision: approval.outcome,
    deciderRole: approval.decider_role,
    decidedAt: approval.decider_role ? approval.resolved_at?.toISOString() ?? null : null,
    exceptionExpiresAt: approval.exception_expires_at?.toISOString() ?? null,
    exceptionActive: approval.exception_active,
  };
}

function humanDetail(approval: Approval) {
  return {
    ...status(approval), project: approval.project_slug, promiseId: approval.promise_slug,
    promiseRevision: approval.promise_rev, prUrl: approval.pr_url, kind: approval.kind, summary: approval.summary,
    sourceCitation: approval.source_citation, impactCounts: approval.impact_counts,
    proposedChange: approval.proposed_change, groupId: approval.routed_group_id,
    requiredDecisions: approval.required_decisions, expiresAt: approval.expires_at.toISOString(),
    requestedAt: approval.requested_at.toISOString(),
  };
}

async function mayReview(client: PoolClient, human: Human, approval: Approval): Promise<boolean> {
  if (!approval.routed_group_id) return human.role === "admin";
  if (human.role !== "approver") return false;
  return Boolean((await client.query(`
    select from group_members where org_id = $1 and group_id = $2 and user_id = $3`,
  [human.orgId, approval.routed_group_id, human.userId])).rowCount);
}

function parseRequest(input: unknown, token: Token) {
  const data = object(input, ["project", "kind", "promiseId", "findingId", "summary", "proposedChange", "prUrl"]);
  const kind = data.kind ?? "promise_change";
  if (kind !== "promise_change" && kind !== "exception") invalid("kind must be promise_change or exception");
  const project = data.project !== undefined ? slug(data.project, "project") : null;
  if (!project && token.project_ids?.length !== 1) invalid("project is required for this credential");
  const proposedChange = data.proposedChange === undefined ? null : object(data.proposedChange, businessFields);
  if (proposedChange && kind === "exception") invalid("Exception requests accept a summary and PR link");
  return {
    project, kind, proposedChange, promiseId: slug(data.promiseId, "promiseId"), prUrl: prLink(data.prUrl),
    findingId: data.findingId === undefined ? null : uuid(data.findingId, "findingId"),
    summary: bounded(data.summary, "summary", 2000),
  };
}

function revisedRecord(existing: PromiseRecord, change: Record<string, unknown> | null, source: string) {
  const { id, promise, severity, value, scope, owner, enforce } = existing;
  const result: Record<string, unknown> = { id, promise, severity, value, scope, owner, enforce, ...change, source };
  for (const field of ["value", "scope", "owner", "enforce"]) {
    if (result[field] == null) delete result[field];
  }
  return readRecord(result);
}

async function requestApproval(client: PoolClient, token: Token, data: ReturnType<typeof parseRequest>) {
  const project = await findProject(client, token.org_id, data.project, token.project_ids);
  const record = await getPromise(client, project.id, data.promiseId);
  if (data.proposedChange) {
    try {
      revisedRecord(record, data.proposedChange, record.source);
    } catch {
      invalid("proposedChange must produce a valid promise record");
    }
  }
  const { rows: [promise] } = await client.query<{ id: string }>(
    "select id from promises where org_id = $1 and slug = $2", [token.org_id, data.promiseId],
  );
  if (data.findingId && !(await client.query(`
    select from findings f join finding_matches m on m.org_id = f.org_id and m.finding_id = f.id
    where f.org_id = $1 and f.project_id = $2 and f.id = $3 and m.promise_id = $4 and m.promise_rev = $5
      and f.pr_ref in ($6, $7)`,
  [token.org_id, project.id, data.findingId, promise!.id, record.meta.rev, data.prUrl, prReference(data.prUrl, project.repo_url)])).rowCount) {
    throw new Problem(404, "finding_not_found", "Finding for this promise and project was not found");
  }
  const { rows: [route] } = await client.query<OwnerRoute>(`
    select owner, group_id, required_decisions, webhook_url from project_owner_routes
    where org_id = $1 and project_id = $2 and owner in ($3, '')
    order by (owner <> '') desc limit 1`, [token.org_id, project.id, record.owner ?? ""]);
  const { rows: [counts] } = await client.query(`
    select count(*)::int as "inScope",
      count(*) filter (where s.kind = 'contract_term')::int as "withContractTerms",
      count(*) filter (where s.kind = 'commitment')::int as "withCommitments"
    from accounts a left join promise_account_scope s
      on s.org_id = a.org_id and s.account_id = a.id and s.promise_id = $2
    where a.org_id = $1 and (s.kind is null and a.attributes @> $3::jsonb or s.kind in ('contract_term', 'commitment'))`,
  [token.org_id, promise!.id, record.scope ?? {}]);
  const { rows: [created] } = await client.query<{ id: string }>(`
    insert into approvals (org_id, project_id, kind, promise_id, promise_rev, finding_id, summary, proposed_change,
      routed_group_id, required_decisions, requested_by, requester_user_id, pr_url, expires_at, route_owner, source_citation, impact_counts)
    select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'token:' || t.id, t.created_by,
      $11, statement_timestamp() + interval '7 days', $12, $13, $14
    from api_tokens t where t.org_id = $1 and t.id = $15 returning id`,
  [token.org_id, project.id, data.kind, promise!.id, record.meta.rev, data.findingId, data.summary, data.proposedChange,
    route?.group_id ?? null, route?.required_decisions ?? 1, data.prUrl, route?.owner ?? "", record.source, counts, token.id]);
  const id = created!.id;
  await client.query(`
    insert into approval_webhook_jobs (org_id, approval_id, kind, route_owner, due_at)
    select $1, $2, event.kind, route.owner, statement_timestamp() + event.delay
    from (values ('requested', $4::text, interval '0 days'), ('reminder', $4::text, interval '1 day'),
      ('escalated', '', interval '2 days')) as event(kind, owner, delay)
    join project_owner_routes route on route.org_id = $1 and route.project_id = $3 and route.owner = event.owner
    join approval_webhook_secrets s on s.org_id = route.org_id and s.project_id = route.project_id
    where route.webhook_url is not null`, [token.org_id, id, project.id, route?.owner ?? ""]);
  return status(await getApproval(client, token.org_id, id));
}

function parseDecision(input: unknown) {
  const data = object(input, ["decision", "note", "source", "expiresAt"]);
  const { decision } = data;
  if (decision !== "approve" && decision !== "reject" && decision !== "exception") invalid("decision must be approve, reject or exception");
  const note = bounded(data.note, "note", 2000);
  const source = decision === "approve" ? bounded(data.source, "source", 2000) : null;
  if (decision !== "approve" && data.source !== undefined) invalid("source is for promise changes");
  let expiresAt: string | null = null;
  if (decision === "exception") {
    const raw = bounded(data.expiresAt, "expiresAt", 32);
    const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/.exec(raw);
    const value = new Date(raw);
    if (!match || !Number.isFinite(+value) || value.toISOString().slice(0, 10) !== match[1]) {
      invalid("expiresAt must be a valid UTC timestamp");
    }
    expiresAt = value.toISOString();
  } else if (data.expiresAt !== undefined) {
    invalid("expiresAt is for exceptions");
  }
  return { decision, note, source, expiresAt };
}

async function notifyDecision(client: PoolClient, approval: Approval) {
  await client.query(`
    insert into approval_webhook_jobs (org_id, approval_id, kind, route_owner, due_at)
    select $1, $2, 'decided', r.owner, statement_timestamp()
    from project_owner_routes r join approval_webhook_secrets s using (org_id, project_id)
    where r.org_id = $1 and r.project_id = $3 and r.owner = $4 and r.webhook_url is not null
    and r.group_id is not distinct from $5::uuid`,
  [approval.org_id, approval.id, approval.project_id, approval.route_owner, approval.routed_group_id]);
}

async function recordDecision(client: PoolClient, human: Human, approval: Approval, data: ReturnType<typeof parseDecision>) {
  if (!approval.pending) throw closed();
  if (approval.kind === "exception" && data.decision === "approve") invalid("An exception needs the exception decision and an expiry");
  if (data.expiresAt) {
    const { rows: [date] } = await client.query<{ valid: boolean }>(`
      select $1::timestamptz > statement_timestamp() and $1::timestamptz <= statement_timestamp() + interval '365 days' as valid`,
    [data.expiresAt]);
    if (!date?.valid) invalid("expiresAt must be in the next 365 days");
  }

  let revision: PromiseRecord | undefined;
  if (data.decision !== "reject") {
    const unchanged = await client.query(`
      select from promises where org_id = $1 and id = $2 and current_rev = $3 and status = 'active' for no key update`,
    [human.orgId, approval.promise_id, approval.promise_rev]);
    if (!unchanged.rowCount) throw new Problem(409, "approval_stale", "Promise changed after the request");
    if (data.decision === "approve") {
      const current = await getPromise(client, approval.project_id, approval.promise_slug);
      revision = revisedRecord(current, approval.proposed_change, data.source!);
    }
  }
  const { rows: votes } = await client.query<{ user_id: string; outcome: Outcome; exception_expires_at: Date | null }>(`
    select user_id, outcome, exception_expires_at from approval_decisions where org_id = $1 and approval_id = $2`,
  [human.orgId, approval.id]);
  if (votes.some((vote) => vote.user_id === human.userId)) throw new Problem(409, "already_decided", "Session already voted on this approval");
  if (data.decision !== "reject" && votes.some((vote) =>
    vote.outcome !== data.decision || (vote.exception_expires_at?.toISOString() ?? null) !== data.expiresAt)) {
    throw new Problem(409, "decision_mismatch", "Approval votes must agree on the outcome and any exception expiry");
  }

  const vote = await client.query(`insert into approval_decisions (org_id, approval_id, user_id, decision, note,
    outcome, decider_role, new_source, exception_expires_at)
    select $1, $2, $3, $4, $5, $6, $7, $8, $9 from approvals
    where org_id = $1 and id = $2 and status = 'pending' and expires_at > clock_timestamp()`,
  [human.orgId, approval.id, human.userId, data.decision === "reject" ? "reject" : "approve",
    data.note, data.decision, human.role, data.source, data.expiresAt]);
  if (!vote.rowCount) throw closed();
  if (data.decision !== "reject" && votes.length + 1 < approval.required_decisions) return status(approval);
  if (revision) {
    await client.query(`
      insert into promise_revisions (org_id, promise_id, rev, promise, value, scope, source, severity, enforce,
        enforce_specified, owner, origin, approval_id, content_hash, created_by)
      values ($1, $2, $3 + 1, $4, $5, $6, $7, $8, $9, $10, $11, 'web', $12, $13, $14)`,
    [human.orgId, approval.promise_id, approval.promise_rev, revision.promise, revision.value ?? null, revision.scope ?? null,
      revision.source, revision.severity, revision.enforce ?? false, revision.enforce !== undefined, revision.owner ?? null,
      approval.id, sha256(renderSection(revision)), `user:${human.userId}`]);
    await client.query("update promises set current_rev = $3 + 1 where org_id = $1 and id = $2",
      [human.orgId, approval.promise_id, approval.promise_rev]);
  }
  await client.query(`update approvals set status = $3, outcome = $4, decider_role = $5,
    resolved_at = statement_timestamp(), exception_expires_at = $6 where org_id = $1 and id = $2`,
  [human.orgId, approval.id, data.decision === "reject" ? "rejected" : "approved", data.decision, human.role, data.expiresAt]);
  await notifyDecision(client, approval);
  return status(await getApproval(client, human.orgId, approval.id));
}

async function expireApprovals(client: PoolClient, orgId: string, approvalId: string | null = null) {
  await client.query(`
    with due as (
      select id, outcome from approvals where org_id = $1 and project_id is not null and ($2::uuid is null or id = $2)
        and (status = 'pending' and expires_at <= statement_timestamp()
          or status = 'approved' and outcome = 'exception' and exception_expired_at is null
            and exception_expires_at <= statement_timestamp())
      order by id limit 100 for update skip locked
    )
    update approvals a set status = 'expired',
      resolved_at = case when due.outcome = 'exception' then a.resolved_at else a.expires_at end,
      exception_expired_at = case when due.outcome = 'exception' then a.exception_expires_at else null end
    from due where a.org_id = $1 and a.id = due.id`, [orgId, approvalId]);
}

export async function runApprovalMaintenance(
  pool: Pool, notifier: Notifier, prune = false, encryptionKey = webhookEncryptionKey(),
) {
  if (prune) await pool.query("select prune_server_replay_state()");
  const { rows: orgs } = await pool.query<{ org_id: string }>("select public.approval_maintenance_orgs() as org_id");
  for (const { org_id: orgId } of orgs) {
    await transaction(pool, async (client) => {
      await setTenant(client, orgId);
      await expireApprovals(client, orgId);
    });
    if (!encryptionKey) continue;
    for (let count = 0; count < 10; count++) {
      const more = await deliverNextWebhook(pool, orgId, notifier, encryptionKey);
      if (!more) break;
    }
  }
}

export async function registerApprovals(app: FastifyInstance, pool: Pool, limiter: TokenLimiter, withOrg: WithOrg) {
  const notifier = new WebhookNotifier();
  const encryptionKey = webhookEncryptionKey();
  let timer: NodeJS.Timeout | undefined;
  let maintenance: Promise<void> | undefined;
  app.addHook("onReady", async () => {
    const { rows: [privilege] } = await pool.query<{ approvals: boolean; prune: boolean }>(`
      select has_function_privilege('public.approval_maintenance_orgs()', 'execute') as approvals,
        has_function_privilege('public.prune_server_replay_state()', 'execute') as prune`);
    if (privilege?.approvals) {
      timer = setInterval(() => {
        maintenance ??= runApprovalMaintenance(pool, notifier, privilege.prune, encryptionKey).catch(() => {
          app.log.warn("Approval maintenance failed");
        }).finally(() => { maintenance = undefined; });
      }, 5_000).unref();
    }
  });
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await maintenance;
  });
  registerAudit(app, pool, limiter);

  app.post<{ Params: Params }>(base, async (request, reply) => {
    const result = await withOrg(request, ["approvals:request"], async (client, token) => {
      const data = parseRequest(request.body, token);
      return idempotent(client, request, token.org_id, `token:${token.id}`, "request", data,
        () => requestApproval(client, token, data));
    });
    return reply.code(202).header("cache-control", "no-store")
      .header("location", `/v1/orgs/${request.params.org}/approvals/${result.id}`).send(result);
  });

  app.get<{ Params: Params }>(`${base}/:id`, async (request, reply) => {
    if (/^Bearer dvs_/i.test(request.headers.authorization ?? "")) {
      const result = await transaction(pool, async (client) => {
        const human = await authenticateHuman(client, request, request.params.org, limiter);
        const id = uuid(request.params.id, "id");
        const approval = await getApproval(client, human.orgId, id);
        if (human.role !== "admin" && !await mayReview(client, human, approval)) throw notFound();
        const { rows: decisions } = await client.query(`
          select outcome as decision, note, new_source as source, decider_role as "deciderRole", decided_at as "decidedAt",
            exception_expires_at as "exceptionExpiresAt"
          from approval_decisions where org_id = $1 and approval_id = $2 order by decided_at, user_id`, [human.orgId, id]);
        return { ...humanDetail(approval), decisions };
      }, true);
      return reply.header("cache-control", "no-store").send(result);
    }
    const result = await withOrg(request, ["approvals:request"], async (client, token) => {
      const id = uuid(request.params.id, "id");
      const approval = await getApproval(client, token.org_id, id, token.project_ids);
      if (approval.expired) await expireApprovals(client, token.org_id, id);
      return status(approval);
    }, false);
    return reply.header("cache-control", "no-store").send(result);
  });

  app.get<{ Params: Params }>(base, async (request, reply) => {
    const result = await transaction(pool, async (client) => {
      const human = await authenticateHuman(client, request, request.params.org, limiter);
      if (human.role !== "admin" && human.role !== "approver") throw forbidden();
      const query = object(request.query, ["status", "group", "cursor"]);
      if (query.status !== undefined && !states.includes(query.status as State)) invalid("status must be an approval state");
      const group = query.group === undefined ? null : uuid(query.group, "group");
      const cursor = query.cursor === undefined ? null : uuid(query.cursor, "cursor");
      const { rows } = await client.query<Approval>(`${approvalSelect}
        where a.org_id = $1 and a.kind in ('promise_change', 'exception')
          and ($2::text is null or (case when a.status = 'pending' and a.expires_at <= statement_timestamp()
            or a.status = 'approved' and a.exception_expires_at <= statement_timestamp() then 'expired' else a.status end) = $2)
          and ($3::uuid is null or a.routed_group_id = $3) and ($4::uuid is null or a.id > $4)
          and ($5 or exists (select from group_members m where m.org_id = $1 and m.group_id = a.routed_group_id and m.user_id = $6))
        order by a.id limit 101`,
      [human.orgId, query.status ?? null, group, cursor, human.role === "admin", human.userId]);
      return { items: rows.slice(0, 100).map(humanDetail), nextCursor: rows.length > 100 ? rows[99]!.id : null };
    }, true);
    return reply.header("cache-control", "no-store").send(result);
  });

  const decide = async (request: Request, reply: FastifyReply) => {
    const result = await transaction(pool, async (client) => {
      const human = await authenticateHuman(client, request, request.params.org, limiter);
      const id = uuid(request.params.id, "id");
      const approval = await getApproval(client, human.orgId, id, null, true);
      if (approval.requester_user_id === human.userId || !await mayReview(client, human, approval)) throw forbidden();
      const data = parseDecision(request.body);
      const actor = `user:${human.userId}`;
      await setAuditActor(client, actor);
      return idempotent(client, request, human.orgId, actor, `decide:${id}`, data, () => recordDecision(client, human, approval, data));
    });
    return reply.header("cache-control", "no-store").send(result);
  };
  app.post<{ Params: Params }>(`${base}/:id/decision`, decide);
  app.post<{ Params: Params }>(`${base}/:id/decisions`, decide);

  app.post<{ Params: Params }>(`${base}/:id/withdraw`, async (request, reply) => {
    const result = await withOrg(request, ["approvals:request"], async (client, token) => {
      const id = uuid(request.params.id, "id");
      if (request.body !== undefined) object(request.body, []);
      const approval = await getApproval(client, token.org_id, id, token.project_ids, true);
      const actor = `token:${token.id}`;
      if (approval.requested_by !== actor) throw new Problem(403, "requester_required", "Only the requester can withdraw this approval");
      await setAuditActor(client, actor);
      return idempotent(client, request, token.org_id, actor, `withdraw:${id}`, {}, async () => {
        if (approval.status === "withdrawn") return status(approval);
        if (!approval.pending) throw closed();
        const withdrawn = await client.query(`
          update approvals set status = 'withdrawn', resolved_at = statement_timestamp()
          where org_id = $1 and id = $2 and status = 'pending' and expires_at > clock_timestamp()`, [token.org_id, id]);
        if (!withdrawn.rowCount) throw closed();
        await notifyDecision(client, approval);
        return status(await getApproval(client, token.org_id, id));
      });
    });
    return reply.header("cache-control", "no-store").send(result);
  });

  async function withAdminProject(client: PoolClient, request: Request) {
    const human = await authenticateHuman(client, request, request.params.org, limiter);
    requireAdmin(human);
    const project = await findProject(client, human.orgId, slug(request.params.project, "project"));
    return { human, project };
  }

  app.get<{ Params: Params }>(routing, async (request, reply) => {
    const result = await transaction(pool, async (client) => {
      const { human, project } = await withAdminProject(client, request);
      const { rows: items } = await client.query(`
        select nullif(owner, '') as owner, group_id as "groupId", required_decisions as "requiredDecisions", webhook_url as "webhookUrl"
        from project_owner_routes where org_id = $1 and project_id = $2 order by owner collate "C"`, [human.orgId, project.id]);
      return { items };
    }, true);
    return reply.header("cache-control", "no-store").send(result);
  });

  app.put<{ Params: Params }>(routing, async (request, reply) => {
    const result = await transaction(pool, async (client) => {
      const { human, project } = await withAdminProject(client, request);
      const data = object(request.body, ["owner", "groupId", "requiredDecisions", "webhookUrl"]);
      const owner = data.owner === null ? "" : bounded(data.owner, "owner", 256);
      const group = owner ? uuid(data.groupId, "groupId") : null;
      if (!owner && data.groupId != null) invalid("The fallback routes to organization administrators");
      const requiredDecisions = data.requiredDecisions ?? 1;
      if (requiredDecisions !== 1 && requiredDecisions !== 2) invalid("requiredDecisions must be 1 or 2");
      const target = data.webhookUrl == null ? null : webhookTarget(bounded(data.webhookUrl, "webhookUrl", 2048))?.href;
      if (target === undefined) invalid("webhookUrl must be an HTTPS URL with a public destination");
      const actor = `user:${human.userId}`;
      await setAuditActor(client, actor);
      return idempotent(client, request, human.orgId, actor, `route-put:${project.id}`,
        { owner, group, requiredDecisions, target }, async () => {
          if (group && !(await client.query("select from groups where org_id = $1 and id = $2", [human.orgId, group])).rowCount) {
            throw new Problem(404, "group_not_found", "Group not found");
          }
          if (target && !(await client.query("select from approval_webhook_secrets where org_id = $1 and project_id = $2",
            [human.orgId, project.id])).rowCount) {
            throw new Problem(409, "webhook_secret_required", "Configure the project webhook signing secret first");
          }
          await client.query(`
            insert into project_owner_routes (org_id, project_id, owner, group_id, required_decisions, webhook_url)
            values ($1, $2, $3, $4, $5, $6) on conflict (org_id, project_id, owner) do update
            set group_id = excluded.group_id, required_decisions = excluded.required_decisions, webhook_url = excluded.webhook_url
            where (project_owner_routes.group_id, project_owner_routes.required_decisions, project_owner_routes.webhook_url)
              is distinct from (excluded.group_id, excluded.required_decisions, excluded.webhook_url)`,
          [human.orgId, project.id, owner, group, requiredDecisions, target]);
          return { owner: owner || null, groupId: group, requiredDecisions, webhookUrl: target };
        });
    });
    return reply.header("cache-control", "no-store").send(result);
  });

  app.delete<{ Params: Params }>(routing, async (request, reply) => {
    const result = await transaction(pool, async (client) => {
      const { human, project } = await withAdminProject(client, request);
      const data = object(request.body, ["owner"]);
      const owner = data.owner === null ? "" : bounded(data.owner, "owner", 256);
      const actor = `user:${human.userId}`;
      await setAuditActor(client, actor);
      return idempotent(client, request, human.orgId, actor, `route-delete:${project.id}`, { owner }, async () => {
        await client.query("delete from project_owner_routes where org_id = $1 and project_id = $2 and owner = $3",
          [human.orgId, project.id, owner]);
        return { owner: owner || null };
      });
    });
    return reply.header("cache-control", "no-store").send(result);
  });

  app.put<{ Params: Params }>(`${routing}/webhook-secret`, async (request, reply) => {
    const result = await transaction(pool, async (client) => {
      const { human, project } = await withAdminProject(client, request);
      if (!encryptionKey) throw new Problem(503, "webhook_encryption_unavailable", "Webhook encryption key is not configured");
      const { secret } = object(request.body, ["secret"]);
      if (typeof secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(secret)) invalid("secret must be 32 bytes in base64url");
      const bytes = Buffer.from(secret, "base64url");
      if (bytes.toString("base64url") !== secret) invalid("secret must be 32 bytes in base64url");
      const actor = `user:${human.userId}`;
      await setAuditActor(client, actor);
      return idempotent(client, request, human.orgId, actor, `webhook-secret:${project.id}`, { secret }, async () => {
        await client.query("select pg_advisory_xact_lock(184305, hashtext($1))", [project.id]);
        const { rows: [stored] } = await client.query<{ secret: Buffer }>(
          "select secret from approval_webhook_secrets where org_id = $1 and project_id = $2", [human.orgId, project.id]);
        const previous = stored && openWebhookSecret(encryptionKey, human.orgId, project.id, stored.secret);
        if (previous?.equals(bytes)) return { configured: true };
        const encrypted = sealWebhookSecret(encryptionKey, human.orgId, project.id, bytes);
        await client.query(`
          insert into approval_webhook_secrets (org_id, project_id, secret) values ($1, $2, $3)
          on conflict (org_id, project_id) do update set secret = excluded.secret`, [human.orgId, project.id, encrypted]);
        return { configured: true };
      });
    });
    return reply.header("cache-control", "no-store").send(result);
  });
}
