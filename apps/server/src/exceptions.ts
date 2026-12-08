import type { FastifyInstance } from "fastify";
import { readPromiseIds } from "./impact.js";
import { invalid } from "./problem.js";
import type { WithProject } from "./server.js";

type Match = { promise_id: string; approval_id: string | null; expires_at: Date | null; decider_role: string | null };

function prUrl(repo: string, number: string, configuredRepo: string | null) {
  if (!configuredRepo) return `https://github.com/${repo}/pull/${number}`;
  try {
    const url = new URL(configuredRepo);
    if (url.protocol === "https:" && url.pathname.replace(/\/$/, "").replace(/\.git$/, "") === `/${repo}`) {
      return `${url.origin}/${repo}/pull/${number}`;
    }
  } catch {
    // An invalid repository setting cannot authorize any exception.
  }
  return null;
}

export function registerExceptions(app: FastifyInstance, projectRoute: string, withProject: WithProject): void {
  app.get<{ Params: { org: string; project: string } }>(`${projectRoute}/exceptions`, async (request, reply) => {
    const items = await withProject(request, ["promises:read"], async (client, token, project) => {
      const query = request.query as Record<string, unknown>;
      if (Object.keys(query).length !== 2 || typeof query.prRef !== "string" || typeof query.promises !== "string") {
        invalid("Specify prRef and promises once each");
      }
      const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d{0,11})$/.exec(query.prRef);
      if (!match || match[1]!.length > 256) invalid("prRef must use owner/name#number");
      const ids = readPromiseIds(query.promises.split(","));
      const { rows: [settings] } = await client.query<{ repo_url: string | null }>(
        "select repo_url from projects where org_id = $1 and id = $2", [token.org_id, project]);
      const link = prUrl(match[1]!, match[2]!, settings?.repo_url ?? null);
      const { rows } = await client.query<Match>(`
        select requested.slug as promise_id, active.id as approval_id, active.exception_expires_at as expires_at, active.decider_role
        from unnest($3::text[]) with ordinality as requested(slug, pos)
        left join promises p on p.org_id = $1 and p.slug = requested.slug and p.status = 'active'
          and promise_is_visible(p.org_id, p.id, $2)
          and exists (select from promise_anchors pa where pa.org_id = p.org_id and pa.promise_id = p.id and pa.project_id = $2)
        left join lateral (
          select a.id, a.exception_expires_at, a.decider_role from approvals a
          where a.org_id = $1 and a.project_id = $2 and a.promise_id = p.id and a.promise_rev = p.current_rev
            and a.pr_url = $4 and a.status = 'approved' and a.outcome = 'exception'
            and finding_is_visible(a.org_id, a.finding_id, $2)
            and a.decider_role in ('admin', 'approver') and a.exception_expires_at > statement_timestamp()
            and (select count(distinct d.user_id) from approval_decisions d
              where d.org_id = a.org_id and d.approval_id = a.id and d.outcome = 'exception'
                and d.decider_role = case when a.routed_group_id is null then 'admin' else 'approver' end
                and d.exception_expires_at = a.exception_expires_at) >= a.required_decisions
          order by a.exception_expires_at desc, a.id limit 1
        ) active on true order by requested.pos`, [token.org_id, project, ids, link]);
      return rows.map((row) => row.approval_id ? {
        promiseId: row.promise_id, active: true, approvalId: row.approval_id,
        expiresAt: row.expires_at!.toISOString(), deciderRole: row.decider_role,
      } : { promiseId: row.promise_id, active: false });
    });
    return reply.header("cache-control", "no-store").send({ items });
  });
}
