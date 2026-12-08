import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runApprovalMaintenance } from "../src/approvals.js";
import { bootstrap, issueToken } from "../src/bootstrap.js";
import { migrate } from "../src/migrate.js";
import { installRuntimeGrants } from "./runtime-grants.js";
import { MemoryNotifier } from "../src/notify.js";
import { buildServer } from "../src/server.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for approval tests in CI");
const ignorePoolError = (): void => {};

describe.skipIf(!databaseUrl)("approval API with PostgreSQL", () => {
  const suffix = randomBytes(6).toString("hex");
  const db = `divina_approvals_${suffix}`;
  const role = `divina_approvals_${suffix}`;
  let control: Pool;
  let owner: Pool;
  let pool: Pool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let acme: Awaited<ReturnType<typeof bootstrap>>;
  let other: Awaited<ReturnType<typeof bootstrap>>;
  let admin: string;
  let legal: string;
  let outsider: string;
  let secondLegal: string;
  let otherAdmin: string;
  let otherApproval: string;
  let otherProject: string;
  let acmeAgent: string;
  const base = "/v1/orgs/acme";
  const project = `${base}/projects/web`;
  const groupId = randomUUID();
  const record = { id: "refund", promise: "Annual refunds are available.", owner: "legal", source: "Terms §4", severity: "review" };
  const request = { project: "web", promiseId: "refund", summary: "Intentional conflict", kind: "promise_change", prUrl: "https://github.com/acme/web/pull/123" };
  const send = (method: "POST" | "PUT" | "GET" | "DELETE" | "PATCH", url: string, token: string, payload?: object, key?: string) =>
    app.inject({ method, url, headers: {
      authorization: `Bearer ${token}`, ...(key ? { "idempotency-key": key } : {}),
    }, payload });
  const create = (overrides: object = {}, key?: string) => send("POST", `${base}/approvals`, acmeAgent, { ...request, ...overrides }, key);

  async function session(orgId: string, membership: string, group = false) {
    const userId = randomUUID();
    const secret = `dvs_${orgId}.${randomBytes(32).toString("base64url")}`;
    await owner.query("insert into users (id, email) values ($1, $2)", [userId, `${userId}@example.test`]);
    await owner.query("insert into memberships values ($1, $2, $3)", [orgId, userId, membership]);
    if (group) await owner.query("insert into group_members values ($1, $2, $3)", [orgId, groupId, userId]);
    await owner.query("insert into approval_sessions (org_id, user_id, secret_hash, expires_at) values ($1, $2, $3, now() + interval '1 hour')",
      [orgId, userId, createHash("sha256").update(secret).digest()]);
    return { secret, userId };
  }

  beforeAll(async () => {
    // The fixture controls delivery through an injected notifier.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.stubEnv("DIVINA_WEBHOOK_ENCRYPTION_KEY", randomBytes(32).toString("base64url"));
    const url = new URL(databaseUrl!);
    const password = randomBytes(15).toString("hex");
    control = new Pool({ connectionString: url.href });
    // Detaching the throwaway database can terminate idle clients during teardown.
    control.on("error", ignorePoolError);
    await control.query(`create database ${db}`);
    await control.query(`create role ${role} login password '${password}'`);
    url.pathname = `/${db}`;
    owner = new Pool({ connectionString: url.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await installRuntimeGrants(owner, role);
    url.username = role;
    url.password = password;
    pool = new Pool({ connectionString: url.href });
    pool.on("error", ignorePoolError);
    acme = await bootstrap(owner, "acme", "web", ["promises:write", "admin"]);
    other = await bootstrap(owner, "other", "web", ["promises:write", "admin", "approvals:request"]);
    await owner.query("insert into groups (org_id, id, name) values ($1, $2, 'Legal')", [acme.orgId, groupId]);
    otherProject = (await owner.query("insert into projects (org_id, slug) values ($1, 'mobile') returning id", [acme.orgId])).rows[0].id;
    admin = (await session(acme.orgId, "admin")).secret;
    const approver = await session(acme.orgId, "approver", true);
    legal = approver.secret;
    secondLegal = (await session(acme.orgId, "approver", true)).secret;
    outsider = (await session(acme.orgId, "approver")).secret;
    otherAdmin = (await session(other.orgId, "admin")).secret;
    acmeAgent = await issueToken(owner, acme.orgId, acme.projectId, ["approvals:request"]);
    await owner.query("update api_tokens set created_by = $1 where id = $2", [approver.userId, acmeAgent.slice(4, 40)]);
    app = await buildServer(pool, { logger: false });
    expect((await send("POST", `${project}/promises`, admin, record)).statusCode).toBe(201);
    expect((await send("POST", "/v1/orgs/other/projects/web/promises", otherAdmin, record)).statusCode).toBe(201);
    const created = await send("POST", "/v1/orgs/other/approvals", other.token, request, "other-request");
    expect(created.statusCode, created.body).toBe(202);
    otherApproval = created.json().id;
  }, 20_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app?.close();
    vi.useRealTimers();
    await pool?.end();
    await owner?.end();
    if (control) {
      try {
        await control.query(`drop database if exists ${db} with (force)`);
        await control.query(`drop role if exists ${role}`);
      } finally {
        await control.end();
      }
    }
  });

  it("routes to a project group and revises the promise after an authorized decision", async () => {
    const routing = `${project}/approval-routing`;
    expect((await send("PUT", routing, admin, { owner: "legal", groupId })).statusCode).toBe(200);
    expect((await send("GET", routing, admin)).json().items).toMatchObject([{ owner: "legal", groupId }]);
    const responses = await Promise.all([create({ proposedChange: { promise: "Revised terms apply." } }, "retry"), create({ proposedChange: { promise: "Revised terms apply." } }, "retry")]);
    expect(responses.map((response) => response.statusCode)).toEqual([202, 202]);
    const { id } = responses[0]!.json();
    expect(responses[1]!.json().id).toBe(id);
    expect((await create({}, "retry")).statusCode).toBe(409);
    const url = `${base}/approvals/${id}`;
    const approval = await send("GET", url, acmeAgent);
    expect(approval.json()).toMatchObject({ id, state: "pending", routedRole: "approver", deciderRole: null, decidedAt: null });
    const decisions = { decision: "approve", note: "Private human note", source: "New approval record" };
    for (const credential of [acmeAgent, acme.token, legal, outsider, otherAdmin]) {
      expect((await send("POST", `${url}/decision`, credential, decisions)).statusCode).toBe(403);
    }
    const resolved = await send("POST", `${url}/decision`, secondLegal, decisions, "decision-retry");
    expect(resolved.statusCode, resolved.body).toBe(200);
    const status = await send("GET", url, acmeAgent);
    expect(status.json()).toMatchObject({ state: "approved", decision: "approve", deciderRole: "approver", decidedAt: expect.any(String) });
    expect(status.body).not.toContain("Private human note");
    expect(status.body).not.toContain("@example.test");
    expect((await send("POST", `${url}/decision`, secondLegal, decisions, "decision-retry")).json().state).toBe("approved");
    expect((await send("POST", `${url}/decision`, secondLegal, decisions)).statusCode).toBe(409);
    expect((await owner.query("select rev, promise, source from promise_revisions where approval_id = $1", [id])).rows)
      .toEqual([{ rev: 2, promise: "Revised terms apply.", source: "New approval record" }]);
  });

  it("falls back to admins and handles reject, withdraw and expiry", async () => {
    const routing = `${project}/approval-routing`;
    expect((await send("DELETE", routing, admin, { owner: "legal" })).statusCode).toBe(200);
    const rejected = await create();
    const first = `${base}/approvals/${rejected.json().id}`;
    expect(rejected.json().routedRole).toBe("admin");
    expect((await send("POST", `${first}/decision`, secondLegal, { decision: "reject", note: "Keep terms" })).statusCode).toBe(403);
    expect((await send("POST", `${first}/decision`, admin, { decision: "reject", note: "Keep terms" })).json().state).toBe("rejected");
    const withdrawn = `${base}/approvals/${(await create()).json().id}`;
    expect((await send("POST", `${withdrawn}/withdraw`, acmeAgent)).json().state).toBe("withdrawn");
    expect((await send("POST", `${withdrawn}/withdraw`, acmeAgent)).json().state).toBe("withdrawn");
    const id = (await create()).json().id;
    await owner.query("update approvals set expires_at = now() - interval '1 second' where id = $1", [id]);
    const expired = `${base}/approvals/${id}`;
    expect((await send("POST", `${expired}/decision`, admin, { decision: "reject", note: "Too late" })).statusCode).toBe(409);
    expect((await send("GET", expired, acmeAgent)).json().state).toBe("expired");
    expect((await owner.query("select status from approvals where id = $1", [id])).rows[0].status).toBe("expired");
  });

  it("lets a person request an exception and never lets them decide it", async () => {
    const { secret, userId } = await session(acme.orgId, "approver");
    const requested = await send("POST", `${base}/approvals`, secret, { ...request, kind: "exception" });
    expect(requested.statusCode, requested.body).toBe(202);
    const { rows: [row] } = await owner.query("select requested_by, requester_user_id from approvals where id = $1", [requested.json().id]);
    expect(row).toEqual({ requested_by: `user:${userId}`, requester_user_id: userId });
    const decision = await send("POST", `${base}/approvals/${requested.json().id}/decision`, secret, { decision: "reject", note: "mine" });
    expect(decision.statusCode).toBe(403);
  });

  it("exposes active exceptions only for the approved revision and exact PR", async () => {
    const id = (await create({ kind: "exception" })).json().id;
    const url = `${base}/approvals/${id}/decision`;
    const { rows: [promise] } = await owner.query("select id, current_rev from promises where org_id = $1 and slug = 'refund'", [acme.orgId]);
    expect((await send("POST", url, admin, { decision: "exception", note: "Temporary exception" })).statusCode).toBe(400);
    const decision = await send("POST", url, admin, {
      decision: "exception", note: "Temporary exception", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(decision.statusCode, decision.body).toBe(200);
    const flag = async (prUrl = request.prUrl, rev = promise.current_rev) => (await owner.query(
      "select approval_exception_active($1, $2, $3, $4, $5) as active",
      [acme.orgId, acme.projectId, promise.id, rev, prUrl],
    )).rows[0].active;
    expect(await flag()).toBe(true);
    expect(await flag(request.prUrl, promise.current_rev + 1)).toBe(false);
    expect(await flag("https://github.com/acme/web/pull/124")).toBe(false);
    await owner.query("update approvals set exception_expires_at = now() - interval '1 second' where id = $1", [id]);
    expect(await flag()).toBe(false);
    expect((await send("GET", `${base}/approvals/${id}`, acmeAgent)).json()).toMatchObject({ state: "expired", exceptionActive: false });
  });

  it("lets a promise reader look up exceptions by current promise, project and exact PR", async () => {
    const reader = await issueToken(owner, acme.orgId, acme.projectId, ["promises:read"]);
    const orgReader = await issueToken(owner, acme.orgId, null, ["promises:read"]);
    const foreignReader = await issueToken(owner, other.orgId, other.projectId, ["promises:read"]);
    const waived = { ...record, id: "waived", severity: "block", enforce: true };
    for (const [target, token, promise] of [[project, admin, waived], [project, admin, { ...waived, id: "other-promise" }],
      ["/v1/orgs/other/projects/web", otherAdmin, waived]] as const) {
      expect((await send("POST", `${target}/promises`, token, promise)).statusCode).toBe(201);
    }
    await owner.query(`insert into promise_anchors (org_id, promise_id, project_id, rev, anchors)
      select org_id, id, $2, 1, 'null'::jsonb from promises where org_id = $1 and slug = 'waived'`, [acme.orgId, otherProject]);
    const lookup = (ref = "acme/web#123", token = reader, target = project) =>
      send("GET", `${target}/exceptions?prRef=${encodeURIComponent(ref)}&promises=waived,other-promise`, token);
    const inactive = { items: [{ promiseId: "waived", active: false }, { promiseId: "other-promise", active: false }] };
    const { id } = (await create({ promiseId: waived.id, kind: "exception" })).json();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const url = `${base}/approvals/${id}/decision`;
    const vote = { decision: "exception", note: "Private exception note", expiresAt };
    expect((await lookup()).json()).toEqual(inactive);
    await owner.query(`update approvals set status = 'approved', outcome = 'exception', decider_role = 'admin',
      exception_expires_at = $2 where id = $1`, [id, expiresAt]);
    expect((await lookup()).json()).toEqual(inactive);
    await owner.query(`update approvals set status = 'pending', outcome = null, decider_role = null,
      exception_expires_at = null where id = $1`, [id]);
    expect((await send("POST", url, acmeAgent, vote)).statusCode).toBe(403);
    expect((await send("POST", url, admin, vote)).statusCode).toBe(200);
    expect((await lookup()).json()).toEqual({ items: [
      { promiseId: "waived", active: true, expiresAt, deciderRole: "admin", approvalId: id },
      { promiseId: "other-promise", active: false },
    ] });
    expect((await lookup("acme/web#124")).json()).toEqual(inactive);
    expect((await lookup("acme/other#123")).json()).toEqual(inactive);
    expect((await lookup("acme/web#123", orgReader, `${base}/projects/mobile`)).json()).toEqual(inactive);
    expect((await lookup("acme/web#123", reader, `${base}/projects/mobile`)).statusCode).toBe(403);
    expect((await lookup("acme/web#123", foreignReader, "/v1/orgs/other/projects/web")).json()).toEqual(inactive);
    expect((await lookup("acme/web#123", foreignReader)).statusCode).toBe(403);
    expect((await lookup("acme/web#123", acmeAgent)).statusCode).toBe(403);
    expect((await lookup("123")).statusCode).toBe(400);
    await owner.query("update approvals set exception_expires_at = now() - interval '1 second' where id = $1", [id]);
    expect((await lookup()).json()).toEqual(inactive);
    await owner.query("update approvals set exception_expires_at = $2 where id = $1", [id, expiresAt]);
    expect((await lookup()).json().items[0].active).toBe(true);
    expect((await send("PUT", `${project}/promises/waived`, admin, { ...waived, source: "New terms" })).statusCode).toBe(200);
    expect((await lookup()).json()).toEqual(inactive);
  });

  it("requires scopes and isolates organizations and token-restricted projects", async () => {
    expect((await send("POST", `${base}/approvals`, acme.token, request)).statusCode).toBe(403);
    expect((await create({ project: "mobile" })).statusCode).toBe(403);
    expect((await create({ summary: "x".repeat(2001) })).statusCode).toBe(400);
    expect((await send("GET", `${base}/approvals/${otherApproval}`, acmeAgent)).statusCode).toBe(404);
    expect((await send("GET", `/v1/orgs/other/approvals/${otherApproval}`, acmeAgent)).statusCode).toBe(403);
    expect((await send("POST", `${base}/approvals/${otherApproval}/decision`, admin, { decision: "reject", note: "No" })).statusCode).toBe(404);
    expect((await send("POST", `${base}/approvals/${otherApproval}/withdraw`, acmeAgent)).statusCode).toBe(404);
    expect((await send("GET", `${project}/approval-routing`, otherAdmin)).statusCode).toBe(403);
    expect((await send("PUT", `${project}/approval-routing/webhook-secret`, otherAdmin, {
      secret: randomBytes(32).toString("base64url"),
    })).statusCode).toBe(403);
    expect((await send("GET", `${base}/audit`, acme.token)).statusCode).toBe(403);
    expect((await send("GET", "/v1/orgs/other/audit/verify", admin)).statusCode).toBe(403);
    const restricted = await issueToken(owner, acme.orgId, otherProject, ["approvals:request"]);
    const id = (await create()).json().id;
    expect((await send("GET", `${base}/approvals/${id}`, restricted)).statusCode).toBe(404);
    const anotherAgent = await issueToken(owner, acme.orgId, acme.projectId, ["approvals:request"]);
    expect((await send("POST", `${base}/approvals/${id}/withdraw`, anotherAgent)).statusCode).toBe(403);
    expect((await send("GET", `${base}/approvals?status=pending`, admin)).body).not.toContain(otherApproval);
  });

  it("links an optional finding to the same project, promise revision and PR", async () => {
    const { rows: [finding] } = await owner.query(`
      with finding as (
        insert into findings (org_id, project_id, pr_ref, reported_by, via)
        values ($1, $2, 'acme/web#123', 'token:test', 'agent') returning id
      )
      insert into finding_matches (org_id, finding_id, promise_id, promise_rev, reasons)
      select $1, f.id, p.id, p.current_rev, '[]'::jsonb from finding f, promises p
      where p.org_id = $1 and p.slug = 'refund' returning finding_id`, [acme.orgId, acme.projectId]);
    const findingId = finding.finding_id;
    expect((await create({ findingId, prUrl: "https://unrelated.example/acme/web/pull/123" })).statusCode).toBe(404);
    expect((await create({ findingId, prUrl: "https://github.com/acme/web/pull/124" })).statusCode).toBe(404);
    expect((await create({ findingId })).statusCode).toBe(202);
  });

  it("requires two distinct agreeing votes when configured on the route", async () => {
    const routing = `${project}/approval-routing`;
    expect((await send("PUT", routing, admin, { owner: "legal", groupId, requiredDecisions: 2 })).statusCode).toBe(200);
    const agent = await issueToken(owner, acme.orgId, acme.projectId, ["approvals:request"]);
    const { id } = (await send("POST", `${base}/approvals`, agent, { ...request, kind: "exception" })).json();
    const statusPath = `${base}/approvals/${id}`;
    const path = `${statusPath}/decisions`;
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const decision = { decision: "exception", note: "Temporary agreement", expiresAt };
    expect((await send("POST", path, legal, decision)).json().state).toBe("pending");
    expect((await send("GET", statusPath, legal)).json().decisions).toMatchObject([
      { decision: decision.decision, note: decision.note, exceptionExpiresAt: expiresAt },
    ]);
    expect((await send("POST", path, legal, decision)).json().code).toBe("already_decided");
    expect((await send("POST", path, secondLegal, { ...decision, expiresAt: new Date(Date.now() + 120_000).toISOString() })).json().code)
      .toBe("decision_mismatch");
    expect((await send("POST", path, secondLegal, decision)).json()).toMatchObject({ state: "approved", exceptionActive: true });
    expect((await send("DELETE", routing, admin, { owner: "legal" })).statusCode).toBe(200);
  });

  it("records durable retry attempts and limits webhook payloads to approval metadata", async () => {
    const expiredId = (await create()).json().id;
    await owner.query("update approvals set expires_at = now() - interval '1 second' where id = $1", [expiredId]);
    const targets = [
      { org: "acme", key: admin, target: "https://acme.example.test/approvals" },
      { org: "other", key: otherAdmin, target: "https://other.example.test/approvals" },
    ];
    for (const { org, key, target } of targets) {
      const routing = `/v1/orgs/${org}/projects/web/approval-routing`;
      const secret = randomBytes(32).toString("base64url");
      expect((await send("PUT", `${routing}/webhook-secret`, key, { secret })).json()).toEqual({ configured: true });
      expect((await send("PUT", routing, key, { owner: null, webhookUrl: target })).statusCode).toBe(200);
      expect((await send("GET", routing, key)).body).not.toContain(secret);
    }
    const { id } = (await create({ summary: "First line\nSecond line" })).json();
    const otherRequest = await send("POST", "/v1/orgs/other/approvals", other.token, request);
    expect(otherRequest.statusCode).toBe(202);
    await owner.query("update projects set impact_exposure = 'counts' where id = $1", [acme.projectId]);
    expect((await send("GET", `${base}/approvals/${id}`, admin)).json().impactCounts)
      .toEqual({ inScope: "<5", withContractTerms: "<5", withCommitments: "<5" });
    expect((await send("GET", `/v1/orgs/other/approvals/${otherRequest.json().id}`, otherAdmin)).json().impactCounts).toBeNull();
    const failing = new MemoryNotifier({ result: "http_error", httpStatus: 503 });
    await runApprovalMaintenance(pool, failing);
    expect((await owner.query("select status from approvals where id = $1", [expiredId])).rows[0].status).toBe("expired");
    expect(failing.deliveries).toHaveLength(2);
    const acmeDelivery = failing.deliveries.find(({ target }) => target === targets[0]!.target)!;
    expect(acmeDelivery.payload).toMatchObject({
      approvalId: id, summary: "First line Second line", impactCounts: { inScope: "<5", withContractTerms: "<5", withCommitments: "<5" },
      decisionPath: `${base}/approvals/${id}`,
    });
    expect(failing.deliveries.find(({ target }) => target === targets[1]!.target)!.payload).toMatchObject({ impactCounts: null });
    expect(JSON.stringify(acmeDelivery.payload)).not.toContain("New approval record");
    const job = async () => (await owner.query("select state, due_at > now() as waiting from approval_webhook_jobs where id = $1",
      [acmeDelivery.id])).rows[0];
    expect(await job()).toEqual({ state: "queued", waiting: true });
    await owner.query("update approval_webhook_jobs set due_at = now() where id = $1", [acmeDelivery.id]);
    const succeeding = new MemoryNotifier();
    await runApprovalMaintenance(pool, succeeding);
    expect(succeeding.deliveries.map(({ id }) => id)).toEqual([acmeDelivery.id]);
    expect(await job()).toMatchObject({ state: "sent" });
    const { rows } = await owner.query("select attempt, result, http_status from approval_webhook_attempts where job_id = $1 order by attempt",
      [acmeDelivery.id]);
    expect(rows).toEqual([
      { attempt: 1, result: "http_error", http_status: 503 },
      { attempt: 2, result: "sent", http_status: 204 },
    ]);
  });

  it("enforces RLS on populated approval tables and the audit checkpoint", async () => {
    const client = await pool.connect();
    try {
      const tables = ["approval_sessions", "project_owner_routes", "approval_webhook_secrets", "approval_idempotency_keys",
        "approval_webhook_jobs", "approval_webhook_attempts", "audit_heads", "audit_events", "approvals"];
      for (const table of tables) {
        expect((await owner.query(`select from ${table} where org_id = $1`, [other.orgId])).rowCount, table).toBeGreaterThan(0);
        expect((await client.query(`select from ${table}`)).rowCount, table).toBe(0);
        await client.query("begin");
        await client.query("select set_config('app.org_id', $1, true)", [acme.orgId]);
        expect((await client.query(`select from ${table} where org_id = $1`, [acme.orgId])).rowCount, table).toBeGreaterThan(0);
        expect((await client.query(`select from ${table} where org_id = $1`, [other.orgId])).rowCount, table).toBe(0);
        await client.query("rollback");
      }
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("exports a verified chain and detects changed and deleted rows", async () => {
    const exported = await send("GET", `${base}/audit`, admin);
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.headers["content-type"]).toMatch(/^application\/x-ndjson/);
    const events = exported.body.trim().split("\n").map((line) => JSON.parse(line));
    expect(events.every((event) => event.orgId === acme.orgId)).toBe(true);
    let previous: string | null = null;
    for (const event of events) {
      expect(event.prevHash).toBe(previous);
      const hash: string = createHash("sha256").update(Buffer.from(previous ?? "", "hex")).update(event.canonical).digest("hex");
      expect(event.hash).toBe(hash);
      previous = hash;
    }
    expect(events.map((event) => event.action)).toEqual(expect.arrayContaining([
      "token.issued", "promise.revised", "approval.requested", "approval.routed",
      "approval.decided", "approval.withdrawn", "approval.expired", "exception.expired",
      "approval.notified", "approval.notification_failed",
    ]));
    expect(exported.body).not.toContain(otherApproval);
    expect((await send("GET", `${base}/audit/verify`, admin)).json().valid).toBe(true);

    await expect(owner.query("update audit_events set action = 'tampered' where org_id = $1", [acme.orgId]))
      .rejects.toThrow("append-only");
    await expect(owner.query("delete from audit_events where org_id = $1", [acme.orgId])).rejects.toThrow("append-only");
    await expect(owner.query("truncate audit_events")).rejects.toThrow("append-only");
    const client = await owner.connect();
    try {
      for (const tamper of [
        "update audit_events set action = 'tampered' where org_id = $1 and seq = (select min(seq) from audit_events where org_id = $1)",
        "delete from audit_events where org_id = $1 and seq = (select max(seq) from audit_events where org_id = $1)",
      ]) {
        await client.query("begin");
        await client.query("alter table audit_events disable trigger audit_events_no_update");
        await client.query(tamper, [acme.orgId]);
        expect((await client.query("select verify_audit_chain($1) as valid", [acme.orgId])).rows[0].valid).toBe(false);
        await client.query("rollback");
      }
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("rechecks source visibility across raw findings, filtered reads, reports, exports, sync and queued webhooks", async () => {
    const allScopes = ["admin", "promises:read", "promises:write", "findings:read", "findings:write",
      "impact:read", "sync:write", "approvals:request"] as const;
    const reader = await issueToken(owner, acme.orgId, null, [...allScopes]);
    const allowed = await issueToken(owner, acme.orgId, acme.projectId, [...allScopes]);
    const hidden = { ...record, id: "restricted-refund", owner: "restricted-team", source: "Synthetic private citation" };
    const excerpt = "Synthetic private excerpt";
    const created = await send("POST", `${project}/sources`, admin,
      { title: "Synthetic visibility fixture", kind: "contract", text: excerpt });
    expect(created.statusCode, created.body).toBe(201);
    const sourceId = created.json().id;
    expect(created.json().visibility).toEqual({ mode: "org-wide" });
    expect((await send("POST", `${project}/promises`, admin, hidden, "publish-source")).statusCode).toBe(201);
    const { rows: [promise] } = await owner.query("select id from promises where org_id = $1 and slug = $2", [acme.orgId, hidden.id]);
    await owner.query(`insert into promise_sources (org_id, promise_id, rev, source_document_id, locator, quote)
      values ($1, $2, 1, $3, 'section 1', $4)`, [acme.orgId, promise.id, sourceId, excerpt]);
    await owner.query(`insert into promise_anchors (org_id, promise_id, project_id, rev, anchors)
      values ($1, $2, $3, 1, 'null'::jsonb)`, [acme.orgId, promise.id, otherProject]);
    expect((await send("PUT", `${project}/promises/${hidden.id}`, admin, hidden)).statusCode).toBe(200);
    expect((await send("GET", `${base}/projects/mobile/promises/${hidden.id}`, reader)).statusCode).toBe(200);
    await owner.query("update projects set impact_exposure = 'counts' where id = $1", [acme.projectId]);
    const routing = `${project}/approval-routing`;
    expect((await send("PUT", `${routing}/webhook-secret`, admin, {
      secret: randomBytes(32).toString("base64url"),
    })).statusCode).toBe(200);
    expect((await send("PUT", routing, admin, { owner: null, webhookUrl: "https://example.test/visibility" })).statusCode).toBe(200);

    const findingBody = { repo: "acme/web", prRef: "acme/web#123", severity: "review", via: "agent", verdict: excerpt,
      matches: [{ promiseId: record.id, reasons: [] }, { promiseId: hidden.id, reasons: [
        { kind: "file", path: "src/refunds.ts", anchor: "*.ts", excerpt },
      ] }] };
    const finding = await send("POST", `${project}/findings`, reader, findingBody, "finding-source");
    expect(finding.statusCode, finding.body).toBe(201);
    const findingId = finding.json().id;
    const rawFinding = `${project}/findings/${findingId}`;
    expect((await send("GET", rawFinding, reader)).json().matches[1].reasons[0].excerpt).toBeUndefined();
    const approvalBody = { ...request, findingId, summary: excerpt };
    const approval = await send("POST", `${base}/approvals`, reader, approvalBody, "approval-source");
    expect(approval.statusCode, approval.body).toBe(202);
    const approvalId = approval.json().id;
    const approvalUrl = `${base}/approvals/${approvalId}`;
    expect((await send("GET", approvalUrl, admin)).json().summary).toBe(excerpt);
    const failing = new MemoryNotifier({ result: "http_error", httpStatus: 503 });
    await runApprovalMaintenance(pool, failing);
    expect(failing.deliveries.some(({ payload }) => "approvalId" in payload && payload.approvalId === approvalId)).toBe(true);

    const markdown = (token: string, etag?: string) => app.inject({
      url: `${project}/export`, headers: {
        authorization: `Bearer ${token}`, accept: "text/markdown", ...(etag ? { "if-none-match": etag } : {}),
      },
    });
    const exported = await markdown(reader);
    expect(exported.body).toContain(hidden.id);
    const syncBody = { baseHash: exported.headers["x-divina-base-hash"], promises: [{ ...hidden, promise: "Repository edit" }] };
    const sync = await send("POST", `${project}/sync/import`, reader, syncBody, "sync-source");
    expect(sync.json().items[0]).toMatchObject({ status: "conflict", fields: { promise: { server: hidden.promise } } });
    const anchorUrl = `${project}/promises/${hidden.id}/anchors`;
    const replace = () => app.inject({ method: "PUT", url: anchorUrl, payload: { anchors: { files: ["src/refunds.ts"] } },
      headers: { authorization: `Bearer ${reader}`, "if-match": '"2"', "idempotency-key": "anchor-source" } });
    expect((await replace()).statusCode).toBe(200);

    const visibilityUrl = `${project}/sources/${sourceId}/visibility`;
    const change = (visibility: object, actor = admin) => send("PATCH", visibilityUrl, actor, { visibility });
    expect((await change({ mode: "project-only" }, reader)).statusCode).toBe(403);
    expect((await change({ mode: "project-only" }, otherAdmin)).statusCode).toBe(403);
    expect((await change({ mode: "project-only" })).statusCode).toBe(200);
    expect((await owner.query(
      "select data from audit_events where subject_id = $1 and action = 'source.visibility_changed' order by seq desc limit 1",
      [sourceId])).rows[0].data).toEqual({ from: { mode: "org-wide" }, to: { mode: "project-only" } });
    expect((await send("GET", `${project}/promises/${hidden.id}`, reader)).statusCode).toBe(200);
    expect((await send("GET", `${base}/projects/mobile/promises/${hidden.id}`, reader)).statusCode).toBe(404);
    expect((await send("GET", `${base}/impact?promises=${hidden.id}`, reader)).statusCode).toBe(404);

    expect((await change({ mode: "restricted", groupIds: [randomUUID()] })).statusCode).toBe(400);
    expect((await change({ mode: "restricted", roles: ["admin"] })).statusCode).toBe(200);
    expect((await send("GET", approvalUrl, admin)).json().summary).toBe(excerpt);
    expect((await change({ mode: "restricted", groupIds: [groupId], tokenIds: [allowed.slice(4, 40)] })).statusCode).toBe(200);
    expect((await send("GET", rawFinding, allowed)).body).toContain(excerpt);
    expect((await send("GET", `${project}/impact?promises=${hidden.id}`, allowed)).statusCode).toBe(200);

    expect((await send("PUT", routing, admin, { owner: hidden.owner, groupId })).statusCode).toBe(200);
    const exception = await send("POST", `${base}/approvals`, allowed, {
      ...request, promiseId: hidden.id, kind: "exception", summary: excerpt,
    });
    expect(exception.statusCode, exception.body).toBe(202);
    const exceptionUrl = `${base}/approvals/${exception.json().id}`;
    expect((await send("GET", exceptionUrl, legal)).json().summary).toBe(excerpt);
    expect((await send("GET", exceptionUrl, outsider)).statusCode).toBe(404);
    const decision = await send("POST", `${exceptionUrl}/decision`, legal, {
      decision: "exception", note: excerpt, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(decision.statusCode, decision.body).toBe(200);
    const exceptions = `${project}/exceptions?prRef=acme%2Fweb%23123&promises=${hidden.id}`;
    expect((await send("GET", exceptions, allowed)).json().items[0].active).toBe(true);
    expect((await send("GET", exceptions, reader)).json()).toEqual({ items: [{ promiseId: hidden.id, active: false }] });
    await owner.query(`delete from group_members where org_id = $1 and group_id = $2
      and user_id = (select user_id from approval_sessions where org_id = $1 and secret_hash = $3)`,
    [acme.orgId, groupId, createHash("sha256").update(legal).digest()]);
    expect((await send("GET", exceptionUrl, legal)).statusCode).toBe(404);

    for (const url of [
      `${project}/promises/${hidden.id}`, rawFinding, approvalUrl, `${project}/impact?promises=${hidden.id}`,
      `${base}/impact?promises=${hidden.id}`,
    ]) {
      const denied = await send("GET", url, reader);
      expect(denied.statusCode, url).toBe(404);
      expect(denied.body).not.toContain(excerpt);
    }
    // Source routes are operator routes: a token is refused outright, and a session outside the audience sees nothing.
    expect((await send("GET", `${project}/sources/${sourceId}`, reader)).statusCode).toBe(403);
    const hiddenSource = await send("GET", `${project}/sources/${sourceId}`, admin);
    expect(hiddenSource.statusCode).toBe(404);
    expect(hiddenSource.body).not.toContain(excerpt);
    expect((await send("POST", `${base}/impact`, reader, { promiseIds: [hidden.id] })).statusCode).toBe(404);
    expect((await send("GET", `${project}/promises?owner=restricted-team&limit=1`, reader)).json()).toEqual({
      items: [], nextCursor: null,
    });
    expect((await send("GET", `${project}/findings?promise=${record.id}`, reader)).json().items)
      .not.toContainEqual(expect.objectContaining({ id: findingId }));
    expect((await send("GET", `${project}/findings?promise=${hidden.id}`, reader)).json()).toEqual({
      items: [], nextCursor: null,
    });
    expect((await send("GET", `${project}/export`, reader)).body).not.toContain(hidden.id);
    const filtered = await markdown(reader, String(exported.headers.etag));
    expect(filtered.statusCode).toBe(200);
    expect(filtered.body).not.toContain(hidden.id);
    expect(filtered.headers["x-divina-base-hash"]).not.toBe(exported.headers["x-divina-base-hash"]);
    expect((await send("POST", `${project}/sync/import`, reader, syncBody)).json().code).toBe("unknown_base_hash");
    expect((await send("POST", `${project}/sync/import`, reader, syncBody, "sync-source")).statusCode).toBe(404);
    expect((await send("POST", `${project}/sync/import`, reader, { promises: [hidden] })).json().items)
      .toEqual([{ id: hidden.id, status: "unknown" }]);
    expect((await replace()).statusCode).toBe(404);
    expect((await send("POST", `${project}/promises`, admin, hidden, "publish-source")).statusCode).toBe(404);
    expect((await send("POST", `${project}/findings`, reader, findingBody, "finding-source")).statusCode).toBe(404);
    expect((await send("POST", `${project}/findings`, reader, findingBody)).statusCode).toBe(404);
    expect((await send("POST", `${base}/approvals`, reader, approvalBody, "approval-source")).statusCode).toBe(404);
    expect((await send("POST", `${base}/approvals`, reader, approvalBody)).statusCode).toBe(404);
    expect((await send("GET", approvalUrl, admin)).statusCode).toBe(404);
    expect((await send("GET", `${base}/approvals?kind=all`, admin)).json().items)
      .not.toContainEqual(expect.objectContaining({ id: approvalId }));
    for (const format of ["ndjson", "csv"]) {
      const audit = await send("GET", `${base}/audit?format=${format}`, admin);
      expect(audit.statusCode, audit.body).toBe(200);
      for (const secret of [excerpt, hidden.id, approvalId, sourceId]) expect(audit.body).not.toContain(secret);
    }
    expect((await send("GET", `${base}/audit/verify`, admin)).json()).toEqual({ valid: true });

    await owner.query("update approval_webhook_jobs set due_at = now() where approval_id = $1 and state = 'queued'", [approvalId]);
    const notifier = new MemoryNotifier();
    await runApprovalMaintenance(pool, notifier);
    expect(notifier.deliveries.some(({ payload }) => "approvalId" in payload && payload.approvalId === approvalId)).toBe(false);
    expect((await owner.query("select distinct state from approval_webhook_jobs where approval_id = $1", [approvalId])).rows)
      .toEqual([{ state: "cancelled" }]);

    const accountPromise = { ...record, id: "source-backed-impact" };
    expect((await send("POST", `${project}/promises`, admin, accountPromise)).statusCode).toBe(201);
    await owner.query(`with account as (
      insert into accounts (org_id, external_ref, attributes) values ($1, 'synthetic', '{}') returning id
    )
    insert into promise_account_scope (org_id, promise_id, account_id, kind, source_document_id)
      select p.org_id, p.id, a.id, 'commitment', $3 from promises p cross join account a
      where p.org_id = $1 and p.slug = $2`, [acme.orgId, accountPromise.id, sourceId]);
    const impactUrl = `${project}/impact?promises=${accountPromise.id}`;
    expect((await send("GET", impactUrl, allowed)).json().promises[0].id).toBe(accountPromise.id);
    expect((await send("GET", impactUrl, reader)).statusCode).toBe(404);
  }, 20_000);
});
