import type { PromiseRecord } from "@getdivina/spec";
import type { PoolClient } from "pg";
import type { Token } from "./auth.js";

export type ApprovalRequest = {
  kind: "promise_change" | "exception" | "repo_edit";
  findingId: string | null;
  summary: string;
  proposedChange: Record<string, unknown> | null;
  prUrl: string | null;
};

export async function createApproval(
  client: PoolClient, token: Token, projectId: string, promiseId: string,
  record: PromiseRecord & { meta: { rev: number } }, data: ApprovalRequest,
) {
  const { rows: [route] } = await client.query<{ owner: string; group_id: string | null; required_decisions: number }>(`
    select owner, group_id, required_decisions from project_owner_routes
    where org_id = $1 and project_id = $2 and owner in ($3, '')
    order by (owner <> '') desc limit 1`, [token.org_id, projectId, record.owner ?? ""]);
  const { rows: [counts] } = await client.query(`
    select count(*)::int as "inScope",
      count(*) filter (where s.kind = 'contract_term')::int as "withContractTerms",
      count(*) filter (where s.kind = 'commitment')::int as "withCommitments"
    from accounts a left join promise_account_scope s
      on s.org_id = a.org_id and s.account_id = a.id and s.promise_id = $2
    where a.org_id = $1 and (s.kind is null and a.attributes @> $3::jsonb or s.kind in ('contract_term', 'commitment'))`,
  [token.org_id, promiseId, record.scope ?? {}]);
  const { rows: [created] } = await client.query<{ id: string }>(`
    insert into approvals (org_id, project_id, kind, promise_id, promise_rev, finding_id, summary, proposed_change,
      routed_group_id, required_decisions, requested_by, requester_user_id, pr_url, expires_at, route_owner, source_citation, impact_counts)
    select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $15, r.user_id,
      $11, statement_timestamp() + interval '7 days', $12, $13, $14
    from (select case when $15 like 'user:%' then substr($15, 6)::uuid
        else (select t.created_by from api_tokens t where t.org_id = $1 and t.id = substr($15, 7)::uuid) end as user_id
      where $15 like 'user:%' or exists (select from api_tokens t where t.org_id = $1 and t.id = substr($15, 7)::uuid)) r
    returning id`,
  [token.org_id, projectId, data.kind, promiseId, record.meta.rev, data.findingId, data.summary, data.proposedChange,
    route?.group_id ?? null, route?.required_decisions ?? 1, data.prUrl, route?.owner ?? "", record.source, counts, token.actor]);
  const id = created!.id;
  await client.query(`
    insert into approval_webhook_jobs (org_id, approval_id, kind, route_owner, due_at)
    select $1, $2, event.kind, route.owner, statement_timestamp() + event.delay
    from (values ('requested', $4::text, interval '0 days'), ('reminder', $4::text, interval '1 day'),
      ('escalated', '', interval '2 days')) as event(kind, owner, delay)
    join project_owner_routes route on route.org_id = $1 and route.project_id = $3 and route.owner = event.owner
    join approval_webhook_secrets s on s.org_id = route.org_id and s.project_id = route.project_id
    where route.webhook_url is not null`, [token.org_id, id, projectId, route?.owner ?? ""]);
  return id;
}
