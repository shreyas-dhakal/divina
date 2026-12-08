import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { databaseCode, setTenant, transaction } from "./db.js";
import { WebhookNotifier, type DeliveryResult, type Notifier } from "./notify.js";
import { openWebhookSecret } from "./webhook-secrets.js";
import { generateWeeklyReport, renderWeeklyReport, type WeeklyReport } from "./weekly-report.js";

const pollInterval = 5_000;
const batchSize = 10;
export type WeeklyReportOptions = { clock?: () => Date; encryptionKey?: Buffer; polling?: boolean };
export const systemClock = () => new Date();

export const runColumns = `id, case when scheduled_at is null then 'manual' else 'scheduled' end as "trigger",
  scheduled_at as "scheduledAt", created_at as "createdAt", state, attempted_at as "attemptedAt",
  finished_at as "finishedAt", result, http_status as "httpStatus"`;

type Run = {
  id: string; trigger: "manual" | "scheduled"; scheduledAt: Date | null; createdAt: Date;
  state: "queued" | "sending" | "sent" | "failed" | "unknown"; attemptedAt: Date | null; finishedAt: Date | null;
  result: string | null; httpStatus: number | null;
};

export async function queueWeeklyReport(
  client: PoolClient, orgId: string, projectId: string, start: Date, end: Date, now: Date, trigger: { manualKey: string } | { slot: Date },
): Promise<Run | undefined> {
  const manualKey = "manualKey" in trigger ? trigger.manualKey : null;
  const slot = "slot" in trigger ? trigger.slot : null;
  if (manualKey !== null) {
    const { rows: [existing] } = await client.query<Run>(`
      select ${runColumns} from weekly_report_runs where org_id = $1 and project_id = $2 and manual_key = $3
    `, [orgId, projectId, manualKey]);
    if (existing) return existing;
  }
  const report = await generateWeeklyReport(client, orgId, projectId, start, end, now);
  const { rows: [run] } = await client.query<Run>(`
    insert into weekly_report_runs (org_id, project_id, scheduled_at, manual_key, created_at, report, markdown)
    values ($1, $2, $3, $4, $5, $6, $7)
    on conflict do nothing returning ${runColumns}
  `, [orgId, projectId, slot, manualKey, now, report, renderWeeklyReport(report)]);
  if (run || manualKey === null) return run;
  // The conflicting request committed while this transaction was building its report.
  const { rows: [existing] } = await client.query<Run>(`
    select ${runColumns} from weekly_report_runs where org_id = $1 and project_id = $2 and manual_key = $3
  `, [orgId, projectId, manualKey]);
  return existing;
}

async function queueNextScheduled(pool: Pool, orgId: string, now: Date): Promise<boolean> {
  return transaction(pool, async (client) => {
    await setTenant(client, orgId);
    const { rows: [due] } = await client.query<{ project_id: string; next_due_at: Date; period_start: Date }>(`
      select project_id, next_due_at, weekly_report_slot(next_due_at, day, hour, timezone, false) as period_start
      from weekly_report_schedules where org_id = $1 and next_due_at <= $2
      order by next_due_at, project_id limit 1 for update skip locked
    `, [orgId, now]);
    if (!due) return false;
    // Advancing the cursor and saving the run are one commit.
    await queueWeeklyReport(client, orgId, due.project_id, due.period_start, due.next_due_at, now, { slot: due.next_due_at });
    await client.query(`
      update weekly_report_schedules set next_due_at = weekly_report_slot(next_due_at, day, hour, timezone, true)
      where org_id = $1 and project_id = $2
    `, [orgId, due.project_id]);
    return true;
  });
}

type Claim = {
  id: string; project_id: string; webhook_url: string; secret: Buffer; recipients: string[];
  org_slug: string; project_slug: string; markdown: string; report: WeeklyReport;
};

async function deliverNextReport(pool: Pool, orgId: string, notifier: Notifier, key: Buffer, clock: () => Date) {
  const claim = await transaction(pool, async (client) => {
    await setTenant(client, orgId);
    const { rows: [run] } = await client.query<Claim>(`
      select r.id, r.project_id, r.markdown, r.report, s.webhook_url, s.secret, s.recipients,
        o.slug as org_slug, p.slug as project_slug
      from weekly_report_runs r
      join weekly_report_schedules s using (org_id, project_id)
      join projects p on p.org_id = r.org_id and p.id = r.project_id
      join orgs o on o.id = r.org_id
      where r.org_id = $1 and r.state = 'queued'
      order by r.created_at, r.scheduled_at nulls last, r.id limit 1 for update of r skip locked
    `, [orgId]);
    if (!run) return;
    await client.query(`
      update weekly_report_runs set state = 'sending', attempted_at = $3 where org_id = $1 and id = $2
    `, [orgId, run.id, clock()]);
    return run;
  });
  if (!claim) return false;

  // Commit the irreversible claim before the network call. A process that dies
  // after this point might already have reached the receiver, so never reclaim it.
  const secret = openWebhookSecret(key, orgId, claim.project_id, claim.secret);
  let delivery: DeliveryResult | { result: "invalid_secret"; httpStatus?: undefined } = { result: "invalid_secret" };
  if (secret) {
    try {
      delivery = await notifier.send({
        id: claim.id, target: claim.webhook_url, secret,
        payload: {
          event: "weekly_report", runId: claim.id, org: claim.org_slug, project: claim.project_slug,
          recipients: claim.recipients, report: claim.report, markdown: claim.markdown,
        },
      });
    } catch {
      delivery = { result: "transport_error" };
    }
  }
  const state = delivery.result === "sent" ? "sent" : delivery.result === "transport_error" ? "unknown" : "failed";
  await transaction(pool, async (client) => {
    await setTenant(client, orgId);
    await client.query(`
      update weekly_report_runs set state = $3, result = $4, http_status = $5, finished_at = $6
      where org_id = $1 and id = $2 and state in ('sending', 'unknown')
    `, [orgId, claim.id, state, delivery.result, delivery.httpStatus ?? null, clock()]);
  });
  return true;
}

export async function runWeeklyReports(pool: Pool, notifier: Notifier, key: Buffer | undefined, clock = systemClock) {
  const now = clock();
  const { rows: orgs } = await pool.query<{ org_id: string }>(
    "select public.weekly_report_maintenance_orgs($1) as org_id", [now],
  );
  let failure: unknown;
  for (const { org_id: orgId } of orgs) {
    try {
      await transaction(pool, async (client) => {
        await setTenant(client, orgId);
        await client.query(`
          update weekly_report_runs set state = 'unknown', result = 'interrupted', finished_at = $2
          where org_id = $1 and state = 'sending' and attempted_at <= $2::timestamptz - interval '1 minute'
        `, [orgId, now]);
      });
      for (let count = 0; count < batchSize; count++) {
        if (!await queueNextScheduled(pool, orgId, now)) break;
      }
      if (!key) continue;
      for (let count = 0; count < batchSize; count++) {
        if (!await deliverNextReport(pool, orgId, notifier, key, clock)) break;
      }
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

export function registerWeeklyPolling(app: FastifyInstance, pool: Pool, clock: () => Date, key: Buffer | undefined) {
  const notifier = new WebhookNotifier();
  let timer: NodeJS.Timeout | undefined;
  let maintenance: Promise<void> | undefined;
  app.addHook("onReady", async () => {
    const { rows: [privilege] } = await pool.query<{ enabled: boolean }>(
      "select has_function_privilege('public.weekly_report_maintenance_orgs(timestamptz)', 'execute') as enabled",
    );
    if (privilege?.enabled) timer = setInterval(() => {
      maintenance ??= runWeeklyReports(pool, notifier, key, clock).catch((error: unknown) => {
        app.log.warn({ code: databaseCode(error) }, "Weekly report maintenance failed");
      }).finally(() => { maintenance = undefined; });
    }, pollInterval).unref();
  });
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await maintenance;
  });
}
