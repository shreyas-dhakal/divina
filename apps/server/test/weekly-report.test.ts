import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap } from "../src/bootstrap.js";
import { migrate } from "../src/migrate.js";
import { WebhookNotifier } from "../src/notify.js";
import { buildServer } from "../src/server.js";
import { runWeeklyReports } from "../src/weekly-scheduler.js";
import { installRuntimeGrants } from "./runtime-grants.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for weekly reporting tests in CI");
const ignorePoolError = (): void => {};

describe.skipIf(!databaseUrl)("weekly reporting with PostgreSQL", () => {
  const database = "divina_weekly_" + randomBytes(6).toString("hex");
  let control: Pool;
  let owner: Pool;
  let pool: Pool;
  let peer: Pool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let project: Awaited<ReturnType<typeof bootstrap>>;
  let session: string;
  let viewer: string;
  const key = randomBytes(32);
  const secret = randomBytes(32);
  let time = new Date("2026-03-07T00:00:00.000Z");
  const clock = () => time;
  const base = "/v1/orgs/acme/projects/web/weekly-report";
  const config = {
    enabled: true, day: 0, hour: 2, timezone: "America/New_York",
    webhookUrl: "https://receiver.example.test/reports", recipients: ["ops@example.test"],
    secret: secret.toString("base64url"),
  };
  const deliveries: { payload: Record<string, unknown>; headers: Record<string, string>; body: Buffer }[] = [];
  let httpStatus = 204;
  const notifier = new WebhookNotifier(async () => ["8.8.8.8"], async (_target, _address, body, headers) => {
    deliveries.push({ payload: JSON.parse(body.toString()), headers, body });
    return httpStatus;
  });
  const run = (databasePool = pool) => runWeeklyReports(databasePool, notifier, key, clock);

  async function createSession(role: string) {
    const userId = randomUUID();
    const value = `dvs_${project.orgId}.${randomBytes(32).toString("base64url")}`;
    await owner.query("insert into users (id, email) values ($1, $2)", [userId, `${userId}@example.test`]);
    await owner.query("insert into memberships values ($1, $2, $3)", [project.orgId, userId, role]);
    await owner.query(`insert into approval_sessions (org_id, user_id, secret_hash, expires_at)
      values ($1, $2, $3, now() + interval '1 hour')`, [project.orgId, userId, createHash("sha256").update(value).digest()]);
    return value;
  }

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    const password = randomBytes(15).toString("hex");
    control = new Pool({ connectionString: url.href });
    control.on("error", ignorePoolError);
    await control.query(`create database ${database}`);
    await control.query(`create role ${database} login password '${password}'`);
    url.pathname = `/${database}`;
    owner = new Pool({ connectionString: url.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await installRuntimeGrants(owner, database);
    url.username = database;
    url.password = password;
    pool = new Pool({ connectionString: url.href });
    pool.on("error", ignorePoolError);
    peer = new Pool({ connectionString: url.href });
    peer.on("error", ignorePoolError);
    project = await bootstrap(owner, "acme", "web", ["admin", "promises:write"]);
    await bootstrap(owner, "acme", "other", ["promises:read"]);
    await bootstrap(owner, "another", "web", ["promises:read"]);
    session = await createSession("admin");
    viewer = await createSession("viewer");
    app = await buildServer(pool, { logger: false, weeklyReports: { clock, encryptionKey: key, polling: false } });
  }, 45_000);

  afterAll(async () => {
    await app?.close();
    await peer?.end();
    await pool?.end();
    await owner?.end();
    if (control) {
      try {
        await control.query(`drop database if exists ${database} with (force)`);
        await control.query(`drop role if exists ${database}`);
      } finally {
        await control.end();
      }
    }
  });

  const call = (method: "GET" | "PUT" | "POST", url: string, payload?: object, idempotency?: string, bearer = session) =>
    app.inject({ method, url, payload, headers: {
      authorization: `Bearer ${bearer}`, ...(idempotency ? { "idempotency-key": idempotency } : {}),
    } });

  it("uses local time across a spring DST gap and records one signed run across workers and restart", async () => {
    expect((await call("GET", base)).statusCode).toBe(404);
    expect((await call("PUT", base, { ...config, timezone: "not/a_zone" })).statusCode).toBe(400);
    expect((await call("PUT", base, { ...config, recipients: ["bad-address"] })).statusCode).toBe(400);
    expect((await call("PUT", base, config, undefined, viewer)).statusCode).toBe(403);
    expect((await call("PUT", base, { ...config, webhookUrl: "https://127.0.0.1/" })).statusCode).toBe(400);
    const { secret: signingSecret, ...settings } = config;
    expect((await call("PUT", base, settings)).statusCode).toBe(400);
    const configured = await call("PUT", base, config);
    expect(configured.statusCode, configured.body).toBe(200);
    expect(configured.body).not.toContain(signingSecret);
    expect(configured.json().nextDueAt).toBe("2026-03-08T07:00:00.000Z");
    expect((await call("PUT", base, settings)).json().nextDueAt).toBe("2026-03-08T07:00:00.000Z");

    const record = { id: "refund", promise: "Annual refunds are available.", source: "Terms §4",
      severity: "review", anchors: { files: ["src/refunds.ts"], confirmed: true } };
    const projectUrl = "/v1/orgs/acme/projects/web";
    expect((await call("POST", `${projectUrl}/promises`, record, undefined, project.token)).statusCode).toBe(201);
    expect((await call("POST", `${projectUrl}/promises`, { ...record, id: "billing", anchors: { ignore: ["tests/**"] } },
      undefined, project.token)).statusCode).toBe(201);
    const fields = [project.orgId, project.projectId];
    const { rows: [finding] } = await owner.query(`insert into findings (org_id, project_id, reported_by, via, created_at, severity)
      values ($1, $2, 'test', 'cli', '2026-03-04T00:00:00Z', 'review') returning id`, fields);
    await owner.query(`insert into approvals (org_id, project_id, kind, finding_id, promise_id, promise_rev, pr_url, summary,
        status, outcome, requested_by, requested_at, expires_at, resolved_at, decider_role, exception_expires_at)
      select $1, $2, 'exception', $3, id, current_rev, 'https://github.com/acme/web/pull/1', 'private note',
        'approved', 'exception', 'test', '2026-03-04T00:00:00Z', '2026-03-15T00:00:00Z',
        '2026-03-05T00:00:00Z', 'admin', '2026-03-10T00:00:00Z'
      from promises where org_id = $1 and slug = 'refund'`, [...fields, finding.id]);
    const { rows: [source] } = await owner.query(`insert into source_documents
      (org_id, project_id, title, kind, sha256, updated_at, body, sensitivity)
      values ($1, $2, 'private title', 'contract', decode('abc0', 'hex'), '2026-01-01T00:00:00Z', 'private body', 'restricted')
      returning id`, fields);

    time = new Date("2026-03-08T06:59:59Z");
    await run();
    expect(deliveries).toHaveLength(0);
    time = new Date("2026-03-08T07:01:00Z");
    await Promise.all([run(), run(peer)]);
    await run(peer);
    expect(deliveries).toHaveLength(1);
    const { payload, headers, body } = deliveries[0]!;
    expect(payload).toMatchObject({
      event: "weekly_report", recipients: config.recipients,
      report: {
        periodStart: "2026-03-01T07:00:00.000Z", periodEnd: "2026-03-08T07:00:00.000Z",
        coverage: { total: 2, anchored: 1, confirmed: 1 },
        newFindings: { total: 1, items: [{ id: finding.id, severity: "review" }] },
        resolvedFindings: { total: 1, items: [{ id: finding.id }] },
        expiringExceptions: { total: 1, items: [{ promiseId: "refund" }] },
        staleSources: { total: 1, items: [{ id: source.id }] },
      },
      markdown: expect.stringContaining("## Promise coverage"),
    });
    expect(body.toString()).not.toMatch(/private (title|body|note)/);
    const timestamp = headers["x-divina-signature"]?.match(/t=(\d+)/)?.[1];
    const expected = createHmac("sha256", secret).update(`${timestamp}.${headers["x-divina-delivery"]}.`).update(body).digest("hex");
    expect(headers["x-divina-signature"]).toBe(`t=${timestamp},v1=${expected}`);
    expect((await call("GET", base)).json().nextDueAt).toBe("2026-03-15T06:00:00.000Z");
    expect((await pool.query("select id from weekly_report_runs")).rows).toEqual([]);
    const { rows: [fold] } = await owner.query<{ due: Date }>(`
      select weekly_report_slot('2026-10-31T00:00Z', 0, 1, 'America/New_York', true) as due
    `);
    expect(fold!.due.toISOString()).toBe("2026-11-01T06:00:00.000Z");

    const history = (await call("GET", `${base}/runs`)).json();
    expect(history.items).toEqual([expect.objectContaining({ state: "sent", trigger: "scheduled", httpStatus: 204 })]);
    const id = history.items[0].id;
    expect(headers["x-divina-delivery"]).toBe(id);
    const detail = await call("GET", `${base}/runs/${id}`);
    expect(detail.json()).toMatchObject({ report: payload.report, markdown: payload.markdown });
    expect((await call("GET", `/v1/orgs/acme/projects/other/weekly-report/runs/${id}`)).statusCode).toBe(404);
    expect((await call("GET", `/v1/orgs/another/projects/web/weekly-report/runs/${id}`)).statusCode).toBe(403);
  }, 30_000);

  it("replays manual triggers and leaves interrupted delivery claims visible without resending", async () => {
    const sentBefore = deliveries.length;
    const schedule = { ...config, enabled: false };
    expect((await call("PUT", base, schedule)).statusCode).toBe(200);
    expect((await call("POST", `${base}/runs`)).statusCode).toBe(400);
    const responses = await Promise.all([
      call("POST", `${base}/runs`, undefined, "manual"),
      call("POST", `${base}/runs`, undefined, "manual"),
    ]);
    expect(responses.map(({ statusCode }) => statusCode)).toEqual([202, 202]);
    const { id } = responses[0].json();
    expect(responses[1].json().id).toBe(id);
    await runWeeklyReports(pool, notifier, undefined, clock);
    expect(deliveries).toHaveLength(sentBefore);
    expect((await call("GET", `${base}/runs/${id}`)).json()).toMatchObject({ state: "queued" });
    httpStatus = 500;
    await run();
    await run(peer);
    expect(deliveries).toHaveLength(sentBefore + 1);
    expect((await call("GET", `${base}/runs/${id}`)).json()).toMatchObject({ state: "failed", httpStatus: 500 });
    const interrupted = (await call("POST", `${base}/runs`, undefined, "interrupted")).json().id;
    await owner.query(`update weekly_report_runs set state = 'sending', attempted_at = $2 where id = $1`, [interrupted, time]);
    time = new Date(time.getTime() + 61_000);
    await run(peer);
    expect(deliveries).toHaveLength(sentBefore + 1);
    expect((await call("GET", `${base}/runs/${interrupted}`)).json()).toMatchObject({ state: "unknown" });
  }, 30_000);
});
