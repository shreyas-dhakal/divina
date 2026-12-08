import type { PoolClient } from "pg";

const itemLimit = 100;
export const weekMs = 7 * 24 * 60 * 60 * 1000;

type ReportItem = { id: string; at: string; severity?: string; promiseId?: string; reason?: string };
type ReportSection = { total: number; items: ReportItem[] };
type Sections = Pick<WeeklyReport, "newFindings" | "resolvedFindings" | "expiringExceptions" | "staleSources">;
export type WeeklyReport = {
  generatedAt: string;
  periodStart: string;
  periodEnd: string;
  coverage: { total: number; anchored: number; confirmed: number };
  newFindings: ReportSection;
  resolvedFindings: ReportSection;
  expiringExceptions: ReportSection;
  staleSources: ReportSection;
};

export async function generateWeeklyReport(
  client: PoolClient, orgId: string, projectId: string, periodStart: Date, periodEnd: Date, now: Date,
): Promise<WeeklyReport> {
  const { rows: [data] } = await client.query<{
    coverage: WeeklyReport["coverage"]; sections: Partial<Sections> | null;
  }>(`
    with latest_anchors as (
      select distinct on (promise_id) promise_id, anchors, confirmed
      from promise_anchors where org_id = $1 and project_id = $2
      order by promise_id, rev desc
    ), active as (
      select p.id, p.slug, p.current_rev, a.confirmed,
        coalesce(jsonb_path_exists(a.anchors, '$.keyvalue() ? (
          (@.key == "files" || @.key == "symbols" || @.key == "keys" || @.key == "literals")
          && @.value.size() > 0)'), false) as anchored
      from latest_anchors a join promises p on p.org_id = $1 and p.id = a.promise_id
      where p.status = 'active'
    ), resolved as (
      select f.id, f.severity,
        max(a.resolved_at) as closed_at
      from findings f join approvals a on a.org_id = f.org_id and a.finding_id = f.id
        and (a.project_id = f.project_id or a.project_id is null)
      where f.org_id = $1 and f.project_id = $2 and a.requested_at < $4
      group by f.id
      having bool_and(a.resolved_at is not null and a.resolved_at < $4)
        and bool_or(a.decider_role is not null)
        and max(a.resolved_at) >= $3
    ), report_items as (
      select 'newFindings' as section, f.created_at as at, f.id,
        jsonb_build_object('severity', f.severity) as fields
      from findings f where f.org_id = $1 and f.project_id = $2 and f.created_at >= $3 and f.created_at < $4
      union all
      select 'resolvedFindings', closed_at, id, jsonb_build_object('severity', severity) from resolved
      union all
      select 'expiringExceptions', a.exception_expires_at, a.id, jsonb_build_object('promiseId', p.slug)
      from approvals a join active p on p.id = a.promise_id and p.current_rev = a.promise_rev
      where a.org_id = $1 and a.project_id = $2 and a.status = 'approved' and a.outcome = 'exception'
        and a.exception_expires_at > $5::timestamptz and a.exception_expires_at <= $5 + interval '168 hours'
      union all
      select 'staleSources', s.updated_at, s.id, jsonb_build_object('reason',
        case when s.effective_to < ($5::timestamptz at time zone 'UTC')::date then 'expired' else 'age' end)
      from source_documents s where s.org_id = $1 and s.project_id = $2
        and (s.updated_at <= $5 - interval '720 hours' or s.effective_to < ($5::timestamptz at time zone 'UTC')::date)
    ), ranked as (
      select *, row_number() over (partition by section order by at desc, id) as rank from report_items
    ), sections as (
      select section, jsonb_build_object('total', count(*), 'items',
        jsonb_agg(jsonb_build_object('at', at, 'id', id) || fields order by rank)
          filter (where rank <= $6)) as summary
      from ranked group by section
    )
    select (select jsonb_build_object('total', count(*),
        'anchored', count(*) filter (where anchored),
        'confirmed', count(*) filter (where anchored and confirmed)) from active) as coverage,
      (select jsonb_object_agg(section, summary) from sections) as sections
  `, [orgId, projectId, periodStart, periodEnd, now, itemLimit]);
  const section = (name: keyof Sections): ReportSection => {
    const dataSection = data!.sections?.[name] ?? { total: 0, items: [] };
    return {
      total: dataSection.total,
      items: dataSection.items.map((item) => ({ ...item, at: new Date(item.at).toISOString() })),
    };
  };
  return {
    generatedAt: now.toISOString(), periodStart: periodStart.toISOString(), periodEnd: periodEnd.toISOString(),
    coverage: data!.coverage, newFindings: section("newFindings"), resolvedFindings: section("resolvedFindings"),
    expiringExceptions: section("expiringExceptions"), staleSources: section("staleSources"),
  };
}

export function renderWeeklyReport(report: WeeklyReport): string {
  const { coverage, periodStart, periodEnd, generatedAt } = report;
  const sections = [
    ["New findings", report.newFindings], ["Resolved findings", report.resolvedFindings],
    ["Expiring exceptions", report.expiringExceptions], ["Stale sources", report.staleSources],
  ] as const;
  const lines = [
    "# Weekly report", "", `Period: ${periodStart} to ${periodEnd}`, `Generated: ${generatedAt}`, "",
    "## Promise coverage", "", `- Active promises: ${coverage.total}`, `- With detector anchors: ${coverage.anchored}`,
    `- With confirmed detector anchors: ${coverage.confirmed}`,
  ];
  for (const [title, { total, items }] of sections) {
    lines.push("", `## ${title} (${total})`, "");
    for (const { id, at, severity, promiseId, reason } of items) {
      lines.push(`- \`${id}\` · ${at} · ${severity ?? promiseId ?? reason}`);
    }
    if (total > items.length) lines.push("", `Showing ${items.length} of ${total}.`);
  }
  return lines.join("\n").trimEnd() + "\n";
}
