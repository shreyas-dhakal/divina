import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { idempotent, registerAccounts } from "./accounts.js";
import {
  countImpact, impactLink, projectImpactSettings, promiseRevisions, readPromiseIds, registerImpact, suppressCount, type Impact,
} from "./impact.js";
import { invalid, Problem } from "./problem.js";
import type { WithOrg, WithProject } from "./server.js";
import { PROJECT_SLUG } from "./validation.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const severities = ["ok", "info", "review", "block"];
const producers = ["action", "agent", "cli"];
const reasonKinds = ["file", "symbol", "key", "literal"];
const repository = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

interface Reason {
  kind: string;
  path: string;
  anchor: string;
  excerpt?: string;
}

function reasonMetadata({ kind, path, anchor }: Reason) {
  return { kind, path, anchor };
}

interface Match {
  promiseId: string;
  reasons: Reason[];
}

function object(input: unknown, fields: string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) invalid("Expected a finding object");
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => !fields.includes(key))) {
    invalid("Finding contains an unsupported field. Send metadata only");
  }
  return record;
}

function text(input: unknown, field: string, maxBytes: number): string {
  if (typeof input !== "string" || !input.trim() || Buffer.byteLength(input) > maxBytes
    || /[\u0000-\u001f\u007f\u0085\u2028\u2029\uD800-\uDFFF]/u.test(input)) {
    invalid(`${field} must be nonempty single-line text of at most ${maxBytes} bytes`);
  }
  return input;
}

function optionalText(input: unknown, field: string, maxBytes: number) {
  return input === undefined ? undefined : text(input, field, maxBytes);
}

function choice(input: unknown, field: string, options: string[]): string {
  if (typeof input !== "string" || !options.includes(input)) invalid(`${field} must be one of ${options.join(", ")}`);
  return input;
}

function readFinding(input: unknown) {
  const body = object(input, ["repo", "prRef", "ref", "headSha", "via", "severity", "verdict", "matches"]);
  const repo = text(body.repo, "repo", 256);
  if (!repository.test(repo)) invalid("repo must use owner/name");
  const prRef = optionalText(body.prRef, "prRef", 280);
  const ref = optionalText(body.ref, "ref", 256);
  const headSha = optionalText(body.headSha, "headSha", 64);
  if (prRef && (!prRef.startsWith(`${repo}#`) || !/^[1-9]\d{0,11}$/.test(prRef.slice(repo.length + 1)))) {
    invalid("prRef must use owner/name#number and match repo");
  }
  if (headSha && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(headSha)) invalid("headSha must be a commit SHA");
  if (!prRef && !ref && !headSha) invalid("A finding requires prRef, ref or headSha");
  if (!Array.isArray(body.matches) || body.matches.length > 100) invalid("matches must contain up to 100 promises");
  const matches: Match[] = body.matches.map((input) => {
    const match = object(input, ["promiseId", "reasons"]);
    const promiseId = text(match.promiseId, "promiseId", 128);
    if (!Array.isArray(match.reasons) || match.reasons.length > 20) invalid("Provide up to 20 reasons per promise");
    return {
      promiseId,
      reasons: match.reasons.map((input): Reason => {
        const reason = object(input, ["kind", "path", "anchor", "excerpt"]);
        const excerpt = optionalText(reason.excerpt, "excerpt", 120)?.trim();
        if (excerpt && /^(?:`{3,}|~{3,}|diff\b|@@|---|\+\+\+|index [a-f\d]+\.\.)/i.test(excerpt)) {
          invalid("excerpt must be redacted detector context");
        }
        return {
          kind: choice(reason.kind, "kind", reasonKinds),
          path: text(reason.path, "path", 512),
          anchor: text(reason.anchor, "anchor", 256),
          ...(excerpt !== undefined && { excerpt }),
        };
      }),
    };
  });
  const ids = readPromiseIds(matches.map(({ promiseId }) => promiseId), true);
  return { ids, matches, repo, prRef, ref, headSha,
    via: choice(body.via, "via", producers),
    severity: choice(body.severity, "severity", severities),
    verdict: optionalText(body.verdict, "verdict", 2048),
  };
}

function readFilters(input: unknown) {
  const query = object(input, ["limit", "cursor", "repo", "pr_ref", "ref", "severity", "promise"]);
  const limit = optionalText(query.limit, "limit", 3) ?? "100";
  if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 500) invalid("limit must be an integer from 1 to 500");
  const cursor = optionalText(query.cursor, "cursor", 48);
  const after = cursor === undefined ? null : Buffer.from(cursor, "base64url").toString("utf8");
  if (after !== null && (!uuid.test(after) || Buffer.from(after).toString("base64url") !== cursor)) invalid("cursor is invalid");
  const repo = optionalText(query.repo, "repo", 256);
  if (repo && !repository.test(repo)) invalid("repo must use owner/name");
  const severity = query.severity === undefined ? undefined : choice(query.severity, "severity", severities);
  const promise = optionalText(query.promise, "promise", 128);
  if (promise && !PROJECT_SLUG.test(promise)) invalid("promise must be a valid promise slug");
  return { limit: Number(limit), after, repo, severity, promise,
    prRef: optionalText(query.pr_ref, "pr_ref", 280), ref: optionalText(query.ref, "ref", 256) };
}

interface Finding {
  id: string;
  repo: string | null;
  prRef: string | null;
  ref: string | null;
  headSha: string | null;
  reportedBy: string;
  via: string;
  severity: string;
  verdict: string | null;
  createdAt: Date;
  matches: Array<Match & { promiseRev: number }>;
  impact?: Impact | null;
  approvalState: Array<{ id: string; status: string }>;
}

async function loadFindings(
  client: PoolClient, org: string, project: string, filters?: ReturnType<typeof readFilters>, findingId?: string,
): Promise<Finding[]> {
  const { rows } = await client.query<Finding>(
    `with page as (
       select f.* from findings f
       where f.org_id = $1 and f.project_id = $2
         and finding_is_visible(f.org_id, f.id, $2)
         and ($3::uuid is null or (f.created_at, f.id) < (
           select c.created_at, c.id from findings c where c.org_id = $1 and c.project_id = $2 and c.id = $3
             and finding_is_visible(c.org_id, c.id, $2)))
         and ($4::uuid is null or f.id = $4)
         and ($5::text is null or f.repo = $5)
         and ($6::text is null or f.pr_ref = $6)
         and ($7::text is null or f.ref = $7)
         and ($8::text is null or f.severity = $8)
         and ($9::text is null or exists (
           select from finding_matches m join promises p on p.org_id = m.org_id and p.id = m.promise_id
           where m.org_id = f.org_id and m.finding_id = f.id and p.slug = $9))
       order by f.created_at desc, f.id desc limit $10
     )
     select f.id, f.repo, f.pr_ref as "prRef", f.ref, f.head_sha as "headSha", f.reported_by as "reportedBy",
       f.via, f.severity, f.verdict, f.created_at as "createdAt", f.impact,
       coalesce(matches.items, '[]') as matches, coalesce(approvals.items, '[]') as "approvalState"
     from page f
     cross join lateral (
       select jsonb_agg(jsonb_build_object('promiseId', p.slug, 'promiseRev', m.promise_rev, 'reasons', m.reasons)
         order by p.slug collate "C") as items
       from finding_matches m join promises p on p.org_id = m.org_id and p.id = m.promise_id
       where m.org_id = f.org_id and m.finding_id = f.id
     ) matches
     cross join lateral (
       select jsonb_agg(jsonb_build_object('id', a.id, 'status', a.status) order by a.requested_at, a.id) as items
       from approvals a where a.org_id = f.org_id and a.finding_id = f.id
         and promise_is_visible(a.org_id, a.promise_id, $2)
     ) approvals
     order by f.created_at desc, f.id desc`,
    [org, project, filters?.after ?? null, findingId ?? null, filters?.repo ?? null, filters?.prRef ?? null,
      filters?.ref ?? null, filters?.severity ?? null, filters?.promise ?? null, filters ? filters.limit + 1 : 1]);
  return rows;
}

function visibleFinding(finding: Finding, showImpact: boolean, mode: Impact["mode"], floor: number, org: string): Finding {
  const { impact, matches, ...fields } = finding;
  const details = { ...fields, matches: matches.map((match) => ({ ...match, reasons: match.reasons.map(reasonMetadata) })) };
  if (!showImpact) return details;
  if (mode === "link-only") {
    const ids = finding.matches.map(({ promiseId }) => promiseId);
    return { ...details, impact: ids.length ? impactLink(org, ids) : null };
  }
  return {
    ...details,
    impact: impact?.mode === "counts" ? { mode: "counts", promises: impact.promises.map((promise) => ({
      ...promise,
      accounts: { inScope: suppressCount(promise.accounts.inScope, floor) },
      conflicting: { count: suppressCount(promise.conflicting.count, floor) },
    })) } : impact,
  };
}

export async function registerFindings(
  app: FastifyInstance, projectRoute: string, withOrg: WithOrg, withProject: WithProject,
): Promise<void> {
  registerAccounts(app, withOrg);
  registerImpact(app, projectRoute, withOrg, withProject);
  const route = `${projectRoute}/findings`;
  type Params = { org: string; project: string; id?: string };

  app.post<{ Params: Params }>(route, async (request, reply) => {
    const finding = await withProject(request, ["findings:write"], async (client, token, project) => {
      const input = readFinding(request.body);
      const { mode, floor } = await projectImpactSettings(client, token.org_id, project);
      const id = await idempotent(client, token, request, `findings.create:${project}`, JSON.stringify(input), async () => {
        const revisions = await promiseRevisions(client, token.org_id, input.ids, project);
        const impact = mode === "counts" ? await countImpact(client, token.org_id, revisions, {}, floor) : null;
        const { rows: [created] } = await client.query<{ id: string }>(
          `insert into findings (org_id, project_id, repo, pr_ref, ref, head_sha, reported_by, via, severity, verdict, impact)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
          [token.org_id, project, input.repo, input.prRef, input.ref, input.headSha, `token:${token.id}`,
            input.via, input.severity, input.verdict, impact]);
        // Keep the validated legacy input in the idempotency hash, but persist only reason metadata.
        const reasons = new Map(input.matches.map((match) => [match.promiseId, match.reasons.map(reasonMetadata)]));
        const matched = revisions.map(({ id, promise_id, promise_rev }) => ({ promise_id, promise_rev, reasons: reasons.get(id) }));
        await client.query(
          `insert into finding_matches (org_id, finding_id, promise_id, promise_rev, reasons)
           select $1, $2, promise_id, promise_rev, reasons
           from jsonb_to_recordset($3::jsonb) as m(promise_id uuid, promise_rev int, reasons jsonb)`,
          [token.org_id, created!.id, JSON.stringify(matched)]);
        return created!.id;
      });
      const [stored] = await loadFindings(client, token.org_id, project, undefined, id);
      if (!stored) throw new Problem(404, "finding_not_found", "Finding not found");
      return visibleFinding(stored, token.scopes.includes("impact:read"), mode, floor, request.params.org);
    });
    return reply.code(201).header("cache-control", "no-store")
      .header("location", `${route.replace(":org", request.params.org).replace(":project", request.params.project)}/${finding.id}`)
      .send(finding);
  });

  app.get<{ Params: Params }>(route, async (request, reply) => {
    const result = await withProject(request, ["findings:read"], async (client, token, project) => {
      const filters = readFilters(request.query);
      const rows = await loadFindings(client, token.org_id, project, filters);
      const { mode, floor } = await projectImpactSettings(client, token.org_id, project);
      const items = rows.slice(0, filters.limit).map((row) =>
        visibleFinding(row, token.scopes.includes("impact:read"), mode, floor, request.params.org));
      return { items, nextCursor: rows.length > filters.limit ? Buffer.from(items.at(-1)!.id).toString("base64url") : null };
    });
    return reply.header("cache-control", "no-store").send(result);
  });

  app.get<{ Params: Params }>(`${route}/:id`, async (request, reply) => {
    const finding = await withProject(request, ["findings:read"], async (client, token, project) => {
      if (!uuid.test(request.params.id!)) invalid("Finding id must be a UUID");
      const [stored] = await loadFindings(client, token.org_id, project, undefined, request.params.id);
      if (!stored) throw new Problem(404, "finding_not_found", "Finding not found");
      const { mode, floor } = await projectImpactSettings(client, token.org_id, project);
      return visibleFinding(stored, token.scopes.includes("impact:read"), mode, floor, request.params.org);
    });
    return reply.header("cache-control", "no-store").send(finding);
  });
}
