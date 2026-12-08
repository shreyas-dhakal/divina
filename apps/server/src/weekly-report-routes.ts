import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { authenticateHuman, requireAdmin, UUID } from "./audit.js";
import type { TokenLimiter } from "./auth.js";
import { transaction } from "./db.js";
import { webhookTarget } from "./notify.js";
import { invalid, Problem } from "./problem.js";
import { PROJECT_SLUG } from "./validation.js";
import { sealWebhookSecret, webhookEncryptionKey } from "./webhook-secrets.js";
import { weekMs } from "./weekly-report.js";
import { queueWeeklyReport, registerWeeklyPolling, runColumns, systemClock, type WeeklyReportOptions } from "./weekly-scheduler.js";

type Params = { org: string; project: string; id?: string };
type Request = FastifyRequest<{ Params: Params }>;
const configColumns = `enabled, day, hour, timezone, webhook_url as "webhookUrl", recipients, next_due_at as "nextDueAt"`;
const configFields = ["enabled", "day", "hour", "timezone", "webhookUrl", "recipients", "secret"];
const missingRun = () => new Problem(404, "weekly_report_run_not_found", "Weekly report run not found");
const missingSchedule = () => new Problem(409, "weekly_report_unconfigured", "Configure a weekly report destination first");

function readSchedule(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("A JSON schedule is required");
  const data = input as Record<string, unknown>;
  if (Object.keys(data).some((key) => !configFields.includes(key))) invalid("Request contains an unknown field");
  const { day, hour, timezone, enabled, recipients = [], secret } = data;
  if (typeof enabled !== "boolean") invalid("enabled must be a boolean");
  if (typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6) invalid("day must be 0 to 6 (Sunday to Saturday)");
  if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) invalid("hour must be 0 to 23");
  if (typeof timezone !== "string" || timezone.length > 100 || !/^(?:UTC|[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(timezone)) {
    invalid("timezone must be an IANA timezone name");
  }
  const target = typeof data.webhookUrl === "string" && data.webhookUrl.length <= 2048 && webhookTarget(data.webhookUrl);
  if (!target) invalid("webhookUrl must be an HTTPS URL with a public destination");
  if (!Array.isArray(recipients) || recipients.length > 50 || recipients.some((entry: unknown) =>
    typeof entry !== "string" || entry.length > 254 || !/^[^@\s\p{C}]+@[^@\s\p{C}]+\.[^@\s\p{C}]+$/u.test(entry))) {
    invalid("recipients must be an array of up to 50 email addresses");
  }
  let bytes: Buffer | null = null;
  if (secret !== undefined) {
    if (typeof secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(secret)) invalid("secret must be 32 bytes in base64url");
    bytes = Buffer.from(secret, "base64url");
    if (bytes.toString("base64url") !== secret) invalid("secret must be 32 bytes in base64url");
  }
  return { enabled, day, hour, timezone, target: target.href, recipients: [...new Set<string>(recipients)], bytes };
}

export function registerWeeklyReportRoutes(
  app: FastifyInstance, pool: Pool, limiter: TokenLimiter, projectRoute: string, options: WeeklyReportOptions = {},
) {
  const base = `${projectRoute}/weekly-report`;
  const clock = options.clock ?? systemClock;
  const key = options.encryptionKey ?? webhookEncryptionKey();
  if (options.polling !== false) registerWeeklyPolling(app, pool, clock, key);

  function requireKey() {
    if (!key) throw new Problem(503, "webhook_encryption_unavailable", "Webhook encryption key is not configured");
    return key;
  }

  async function withAdminProject<T>(
    request: Request, work: (client: PoolClient, orgId: string, projectId: string) => Promise<T>, readOnly = false,
  ) {
    return transaction(pool, async (client) => {
      const human = await authenticateHuman(client, request, request.params.org, limiter);
      requireAdmin(human);
      const { project } = request.params;
      if (!PROJECT_SLUG.test(project)) invalid("project must be a valid project slug");
      const { rows: [row] } = await client.query<{ id: string }>(
        "select id from projects where org_id = $1 and slug = $2", [human.orgId, project],
      );
      if (!row) throw new Problem(404, "project_not_found", "Project not found");
      return work(client, human.orgId, row.id);
    }, readOnly);
  }

  app.get<{ Params: Params }>(base, async (request, reply) => {
    const config = await withAdminProject(request, async (client, orgId, projectId) => {
      const { rows: [row] } = await client.query(`
        select ${configColumns} from weekly_report_schedules where org_id = $1 and project_id = $2
      `, [orgId, projectId]);
      if (!row) throw new Problem(404, "weekly_report_unconfigured", "Weekly report schedule not found");
      return row;
    }, true);
    return reply.header("cache-control", "no-store").send(config);
  });

  app.put<{ Params: Params }>(base, { bodyLimit: 24 * 1024 }, async (request, reply) => {
    const config = await withAdminProject(request, async (client, orgId, projectId) => {
      const { enabled, day, hour, timezone, target, recipients, bytes } = readSchedule(request.body);
      const encryptionKey = enabled || bytes ? requireKey() : key;
      if (!(await client.query("select 1 from pg_timezone_names where name = $1", [timezone])).rowCount) {
        invalid("timezone must be an IANA timezone name recognized by the database");
      }
      const encrypted = bytes && sealWebhookSecret(encryptionKey!, orgId, projectId, bytes);
      const now = clock();
      // Insert only with a secret. An update can keep the existing ciphertext, and
      // changing delivery details leaves an already-due slot intact.
      const { rows: [inserted] } = await client.query(`
        insert into weekly_report_schedules (org_id, project_id, enabled, day, hour, timezone, webhook_url, recipients, secret, next_due_at)
        select $1, $2, $3, $4, $5, $6, $7, $8, $9::bytea,
          case when $3 then weekly_report_slot($10, $4, $5, $6, true) end
        where $9::bytea is not null
        on conflict (org_id, project_id) do nothing returning ${configColumns}
      `, [orgId, projectId, enabled, day, hour, timezone, target, recipients, encrypted, now]);
      if (inserted) return inserted;
      const { rows: [updated] } = await client.query(`
        update weekly_report_schedules set enabled = $3, day = $4, hour = $5, timezone = $6, webhook_url = $7,
          recipients = $8, secret = coalesce($9, secret),
          next_due_at = case
            when not $3 then null
            when enabled and (day, hour, timezone) = ($4, $5, $6) then next_due_at
            else weekly_report_slot($10, $4, $5, $6, true)
          end
        where org_id = $1 and project_id = $2 returning ${configColumns}
      `, [orgId, projectId, enabled, day, hour, timezone, target, recipients, encrypted, now]);
      if (!updated) invalid("secret is required when configuring a project for the first time");
      return updated;
    });
    return reply.header("cache-control", "no-store").send(config);
  });

  app.post<{ Params: Params }>(`${base}/runs`, async (request, reply) => {
    const run = await withAdminProject(request, async (client, orgId, projectId) => {
      requireKey();
      const manualKey = request.headers["idempotency-key"];
      if (typeof manualKey !== "string" || !/^[!-~]{1,128}$/.test(manualKey)) {
        invalid("Idempotency-Key must have 1 to 128 visible ASCII characters");
      }
      if (request.body !== undefined) invalid("The manual trigger takes no request body");
      if (!(await client.query("select 1 from weekly_report_schedules where org_id = $1 and project_id = $2",
        [orgId, projectId])).rowCount) throw missingSchedule();
      const now = clock();
      return (await queueWeeklyReport(client, orgId, projectId, new Date(now.getTime() - weekMs), now, now, { manualKey }))!;
    });
    return reply.code(202).header("cache-control", "no-store")
      .header("location", `/v1/orgs/${request.params.org}/projects/${request.params.project}/weekly-report/runs/${run.id}`)
      .send(run);
  });

  app.get<{ Params: Params; Querystring: { before?: string } }>(`${base}/runs`, async (request, reply) => {
    const result = await withAdminProject(request, async (client, orgId, projectId) => {
      const { before } = request.query;
      if (before !== undefined && (typeof before !== "string" || !UUID.test(before))) invalid("before must be a run UUID");
      const { rows } = await client.query<{ id: string }>(`
        select ${runColumns} from weekly_report_runs
        where org_id = $1 and project_id = $2 and ($3::uuid is null or (created_at, id) < (
          select created_at, id from weekly_report_runs where org_id = $1 and project_id = $2 and id = $3
        ))
        order by created_at desc, id desc limit 51
      `, [orgId, projectId, before ?? null]);
      return { items: rows.slice(0, 50), nextCursor: rows.length > 50 ? rows[49]!.id : null };
    }, true);
    return reply.header("cache-control", "no-store").send(result);
  });

  app.get<{ Params: Params }>(`${base}/runs/:id`, async (request, reply) => {
    const run = await withAdminProject(request, async (client, orgId, projectId) => {
      const { id } = request.params;
      if (!id || !UUID.test(id)) invalid("id must be a run UUID");
      const { rows: [row] } = await client.query(`
        select ${runColumns}, report, markdown from weekly_report_runs where org_id = $1 and project_id = $2 and id = $3
      `, [orgId, projectId, id]);
      if (!row) throw missingRun();
      return row;
    }, true);
    return reply.header("cache-control", "no-store").send(run);
  });
}
