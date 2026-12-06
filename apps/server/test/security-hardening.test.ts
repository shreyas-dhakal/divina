import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostedClient } from "@getdivina/remote-store";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runApprovalMaintenance } from "../src/approvals.js";
import { auditCheckpointCommand } from "../src/audit-checkpoint.js";
import * as db from "../src/db.js";
import { bootstrap, issueToken } from "../src/bootstrap.js";
import { migrate } from "../src/migrate.js";
import { WebhookNotifier } from "../src/notify.js";
import { buildServer } from "../src/server.js";
import { installRuntimeGrants } from "./runtime-grants.js";

const databaseUrl = process.env.DATABASE_URL;
const ignorePoolError = (): void => {};
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for server hardening tests in CI");

describe.skipIf(!databaseUrl)("hosted server hardening", () => {
  const database = "divina_hardening_" + randomBytes(6).toString("hex");
  const role = database + "_app";
  const project = "/v1/orgs/acme/projects/web";
  const validRecord = (id: string) => ({
    id, promise: "Refunds are available for 30 days.", source: "Terms", severity: "review",
    value: { days: 30 },
  });
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  let control: Pool;
  let owner: Pool;
  let runtime: Pool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let tenant: Awaited<ReturnType<typeof bootstrap>>;
  let userSession: string;
  let runtimeUrl: string;

  beforeAll(async () => {
    // The fixture controls delivery through an injected notifier.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.stubEnv("DIVINA_WEBHOOK_ENCRYPTION_KEY", randomBytes(32).toString("base64url"));
    const url = new URL(databaseUrl!);
    const password = randomBytes(24).toString("hex");
    control = new Pool({ connectionString: url.href });
    control.on("error", ignorePoolError);
    await control.query(`create database ${database}`);
    await control.query(`create role ${role} login password '${password}'`);
    url.pathname = "/" + database;
    owner = new Pool({ connectionString: url.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await installRuntimeGrants(owner, role);
    tenant = await bootstrap(owner, "acme", "web", [
      "admin", "promises:read", "promises:write", "sync:write", "impact:read", "findings:write",
    ]);
    const user = randomUUID();
    userSession = `dvs_${tenant.orgId}.${randomBytes(32).toString("base64url")}`;
    await owner.query("insert into users (id, email) values ($1, $2)", [user, user + "@example.test"]);
    await owner.query("insert into memberships values ($1, $2, 'admin')", [tenant.orgId, user]);
    await owner.query(
      "insert into approval_sessions (org_id, user_id, secret_hash, expires_at) values ($1, $2, $3, now() + interval '1 hour')",
      [tenant.orgId, user, createHash("sha256").update(userSession).digest()],
    );
    url.username = role;
    url.password = password;
    runtimeUrl = url.href;
    runtime = new Pool({ connectionString: url.href, max: 1 });
    runtime.on("error", ignorePoolError);
    app = await buildServer(runtime, { logger: false });
  }, 20_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app?.close();
    vi.useRealTimers();
    await runtime?.end();
    await owner?.end();
    await control?.query(`drop database if exists ${database} with (force)`);
    await control?.query(`drop role if exists ${role}`);
    await control?.end();
  });

  it("attributes publish and anchor writes to the authenticated token", async () => {
    const headers = auth(tenant.token);
    const id = "audit-attribution";
    const prior = await owner.query("select seq, hash from audit_events where org_id = $1 order by seq", [tenant.orgId]);
    expect(prior.rows.length).toBeGreaterThan(0);
    const created = await app.inject({ method: "POST", url: project + "/promises", headers, payload: validRecord(id) });
    expect(created.statusCode).toBe(201);
    const revised = await app.inject({
      method: "PUT", url: project + `/promises/${id}/anchors`, headers: { ...headers, "if-match": '"1"' },
      payload: { anchors: { literals: ["30"], confirmed: true }, confirmedBy: "Release reviewer" },
    });
    expect(revised.statusCode).toBe(200);
    const audit = await owner.query(
      "select actor_kind, actor_id, action, data from audit_events where org_id = $1 and seq > $2 order by seq",
      [tenant.orgId, prior.rows.at(-1)!.seq],
    );
    const tokenId = tenant.token.split(".")[0]!.slice(4);
    expect(audit.rows).toEqual([
      expect.objectContaining({ actor_kind: "token", actor_id: tokenId, action: "promise.created" }),
      expect.objectContaining({ actor_kind: "token", actor_id: tokenId, action: "promise.revised" }),
      expect.objectContaining({ actor_kind: "token", actor_id: tokenId, action: "anchors.revised" }),
      expect.objectContaining({ actor_kind: "token", actor_id: tokenId, action: "anchors.revised",
        data: expect.objectContaining({ confirmedBy: "Release reviewer" }) }),
      expect.objectContaining({ actor_kind: "token", actor_id: tokenId, action: "anchors.confirmed",
        data: expect.objectContaining({ confirmedBy: "Release reviewer" }) }),
    ]);
    expect((await owner.query("select seq, hash from audit_events where org_id = $1 and seq <= $2 order by seq",
      [tenant.orgId, prior.rows.at(-1)!.seq])).rows).toEqual(prior.rows);
    const verified = await app.inject({ url: "/v1/orgs/acme/audit/verify", headers: auth(userSession) });
    expect(verified.json()).toEqual({ valid: true });
  });

  it("verifies externally retained audit checkpoints after appends and detects a different history", async () => {
    const key = randomBytes(32);
    const env = { DATABASE_URL: runtimeUrl, DIVINA_AUDIT_CHECKPOINT_KEY: key.toString("base64url") };
    const directory = await mkdtemp(join(tmpdir(), "divina-checkpoint-"));
    try {
      const path = join(directory, "checkpoint.json");
      const create = ["create", tenant.orgId, "--file", path];
      const verify = ["verify", tenant.orgId, path];
      await auditCheckpointCommand(create, env);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      const original = await readFile(path, "utf8");
      const checkpoint = JSON.parse(original);
      expect(checkpoint).toMatchObject({ version: 1, orgId: tenant.orgId, seq: expect.stringMatching(/^\d+$/),
        hash: expect.stringMatching(/^[0-9a-f]{64}$/), mac: expect.stringMatching(/^[0-9a-f]{64}$/) });
      await expect(auditCheckpointCommand(create, env)).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(original);

      const published = await app.inject({ method: "POST", url: project + "/promises",
        headers: auth(tenant.token), payload: validRecord("after-checkpoint") });
      expect(published.statusCode).toBe(201);
      await expect(auditCheckpointCommand(verify, env)).resolves.toBe("Audit checkpoint verified");
      const current = JSON.parse((await auditCheckpointCommand(["create", tenant.orgId, "--previous", path], env))!);
      expect(BigInt(current.seq)).toBeGreaterThan(BigInt(checkpoint.seq));
      await expect(auditCheckpointCommand(verify, { ...env, DIVINA_AUDIT_CHECKPOINT_KEY: undefined })).rejects
        .toThrow("DIVINA_AUDIT_CHECKPOINT_KEY");
      await expect(auditCheckpointCommand(verify, { ...env, DIVINA_AUDIT_CHECKPOINT_KEY: randomBytes(32).toString("base64url") }))
        .rejects.toThrow("authentication failed");
      await expect(auditCheckpointCommand(["verify", randomUUID(), path], env)).rejects.toThrow("different organization");

      // A signed checkpoint from another synthetic history at the same sequence still must match the live prefix.
      const hash = randomBytes(32).toString("hex");
      const mac = createHmac("sha256", key)
        .update(JSON.stringify(["divina-audit-checkpoint", 1, checkpoint.orgId, checkpoint.seq, hash])).digest("hex");
      const alternate = join(directory, "alternate.json");
      await writeFile(alternate, JSON.stringify({ ...checkpoint, hash, mac }));
      await expect(auditCheckpointCommand(["verify", tenant.orgId, alternate], env)).rejects.toThrow("history differs");
      await expect(auditCheckpointCommand(["create", tenant.orgId, "--previous", alternate], env)).rejects
        .toThrow("history differs");
      const local = await app.inject({ url: "/v1/orgs/acme/audit/verify", headers: auth(userSession) });
      expect(local.json()).toEqual({ valid: true });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("escapes formula-leading cells already in audit history", async () => {
    for (const prefix of ["=", "+", "-", "@", "\t", "\r"]) {
      await owner.query("select append_audit_event($1, $2, 'fixture.created', 'fixture', 'legacy', '{}')",
        [tenant.orgId, "user:" + prefix + "legacy"]);
    }
    const csv = await app.inject({ url: "/v1/orgs/acme/audit?format=csv", headers: auth(userSession) });
    expect(csv.statusCode).toBe(200);
    for (const prefix of ["=", "+", "-", "@", "\t", "\r"]) expect(csv.body).toContain(`"'${prefix}legacy"`);
  });

  it("returns the ordinary not-found response for a slug outside the token's projects", async () => {
    const mobile = await owner.query<{ id: string }>(
      "insert into projects (org_id, slug) values ($1, 'mobile') returning id", [tenant.orgId],
    );
    const otherToken = await issueToken(owner, tenant.orgId, mobile.rows[0]!.id, ["promises:write", "admin"]);
    const existing = validRecord("only-on-mobile");
    expect((await app.inject({ method: "POST", url: "/v1/orgs/acme/projects/mobile/promises",
      headers: auth(otherToken), payload: existing })).statusCode).toBe(201);
    const visible = validRecord("visible-on-web");
    expect((await app.inject({ method: "POST", url: project + "/promises",
      headers: auth(tenant.token), payload: visible })).statusCode).toBe(201);
    const response = await app.inject({ method: "POST", url: project + "/promises",
      headers: auth(tenant.token), payload: existing });
    const missing = await app.inject({ url: project + "/promises/unknown-on-web", headers: auth(tenant.token) });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual(missing.json());
    expect((await app.inject({ method: "POST", url: project + "/promises",
      headers: auth(tenant.token), payload: visible })).statusCode).toBe(409);
  });

  it("requires write access to every project for a shared promise revision", async () => {
    const { rows: [sibling] } = await owner.query<{ id: string }>(
      "insert into projects (org_id, slug) values ($1, 'shared-sibling') returning id", [tenant.orgId],
    );
    const record = validRecord("shared-refunds");
    const headers = auth(tenant.token);
    expect((await app.inject({ method: "POST", url: project + "/promises", headers, payload: record })).statusCode).toBe(201);
    // Provision a shared promise through the owner fixture. The API only creates single-project promises.
    await owner.query(`
      insert into promise_anchors (org_id, promise_id, project_id, rev, anchors)
      select org_id, id, $3, 1, 'null'::jsonb from promises where org_id = $1 and slug = $2`,
    [tenant.orgId, record.id, sibling!.id]);
    const orgToken = await issueToken(owner, tenant.orgId, null, ["admin", "promises:read", "promises:write"]);
    const siblingUrl = `/v1/orgs/acme/projects/shared-sibling/promises/${record.id}`;
    const before = await app.inject({ url: siblingUrl, headers: auth(orgToken) });
    expect(before.statusCode).toBe(200);

    const url = `${project}/promises/${record.id}`;
    const revised = { ...record, promise: "Refunds are available for 45 days.", value: { days: 45 } };
    const denied = await app.inject({ method: "PUT", url, headers, payload: revised });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("shared_promise_forbidden");
    expect((await app.inject({ url: siblingUrl, headers: auth(orgToken) })).json()).toEqual(before.json());

    const anchors = await app.inject({ method: "PUT", url: url + "/anchors",
      headers: { ...headers, "if-match": '"1"' }, payload: { anchors: { literals: ["refund"] } } });
    expect(anchors.statusCode).toBe(200);
    expect((await app.inject({ url: siblingUrl, headers: auth(orgToken) })).json()).toEqual(before.json());
    expect((await app.inject({ method: "PUT", url, headers: auth(orgToken), payload: revised })).statusCode).toBe(200);
    expect((await app.inject({ url: siblingUrl, headers: auth(orgToken) })).json().promise).toBe(revised.promise);
  });

  it("limits unauthenticated bursts before using the database and ignores forwarded IPs by default", async () => {
    const limited = await buildServer(runtime, { logger: false, preAuthPerAddress: 2, preAuthPerOrg: 4, trustProxy: false });
    const url = project + "/promises";
    const invalid = auth(tenant.token.replace(/.$/, (last) => last === "a" ? "b" : "a"));
    try {
      for (let index = 1; index <= 2; index++) {
        expect((await limited.inject({ url, remoteAddress: "192.0.2.1",
          headers: { ...invalid, "x-forwarded-for": `192.0.2.${index + 10}` } })).statusCode).toBe(401);
      }
      expect((await limited.inject({ url, remoteAddress: "192.0.2.1", headers: invalid })).statusCode).toBe(429);
      const connection = await runtime.connect();
      try {
        const refused = await Promise.race([
          limited.inject({ url, remoteAddress: "192.0.2.1", headers: invalid }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Request waited for the database")), 500).unref()),
        ]);
        expect(refused.statusCode).toBe(429);
        expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
      } finally {
        connection.release();
      }
      expect((await limited.inject({ url, remoteAddress: "192.0.2.2", headers: auth(tenant.token) })).statusCode).toBe(200);
      expect((await limited.inject({ url, remoteAddress: "192.0.2.3", headers: invalid })).statusCode).toBe(401);
      expect((await limited.inject({ url, remoteAddress: "192.0.2.4", headers: invalid })).statusCode).toBe(429);
    } finally {
      await limited.close();
    }
  });

  it("does not charge health probes to the pre-auth address budget", async () => {
    const limited = await buildServer(runtime, { logger: false, preAuthPerAddress: 1 });
    try {
      expect((await limited.inject({ url: "/healthz" })).statusCode).toBe(200);
      expect((await limited.inject({ url: project + "/promises" })).statusCode).toBe(401);
      expect((await limited.inject({ url: project + "/promises" })).statusCode).toBe(429);
      expect((await limited.inject({ method: "HEAD", url: "/healthz?probe=1" })).statusCode).toBe(200);
      expect((await limited.inject({ url: "/healthz" })).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it("uses forwarded addresses from a configured proxy", async () => {
    const proxied = await buildServer(runtime, { logger: false, preAuthPerAddress: 1, trustProxy: ["127.0.0.1"] });
    const request = (address: string) => proxied.inject({
      url: project + "/promises", remoteAddress: "127.0.0.1",
      headers: { ...auth(tenant.token), "x-forwarded-for": address },
    });
    try {
      expect((await request("192.0.2.1")).statusCode).toBe(200);
      expect((await request("192.0.2.1")).statusCode).toBe(429);
      expect((await request("192.0.2.2")).statusCode).toBe(200);
    } finally {
      await proxied.close();
    }
  });

  it("omits excerpts from finding writes, reads, and replays, including legacy findings", async () => {
    const id = "excerpt-policy";
    const headers = auth(tenant.token);
    expect((await app.inject({ method: "POST", url: project + "/promises",
      headers, payload: validRecord(id) })).statusCode).toBe(201);
    const send = (excerpt: string, idempotencyKey?: string) => app.inject({ method: "POST", url: project + "/findings",
      headers: idempotencyKey ? { ...headers, "idempotency-key": idempotencyKey } : headers,
      payload: { repo: "acme/web", ref: "main", via: "action", severity: "review",
        matches: [{ promiseId: id, reasons: [{ kind: "file", path: "refund.ts", anchor: "refund.ts", excerpt }] }],
      },
    });
    const accepted = await send("  [redacted]  ", "legacy-excerpt");
    expect(accepted.statusCode).toBe(201);
    const findingId = accepted.json().id;
    const reasons = [{ kind: "file", path: "refund.ts", anchor: "refund.ts" }];
    expect(accepted.json().matches[0].reasons).toEqual(reasons);
    const stored = await owner.query("select reasons from finding_matches where finding_id = $1", [findingId]);
    expect(stored.rows[0]?.reasons).toEqual(reasons);
    await owner.query("update finding_matches set reasons = $2 where finding_id = $1",
      [findingId, JSON.stringify([{ ...reasons[0], excerpt: "[legacy]" }])]);
    const reader = await issueToken(owner, tenant.orgId, tenant.projectId, ["findings:read"]);
    const detail = await app.inject({ url: `${project}/findings/${findingId}`, headers: auth(reader) });
    expect(detail.json().matches[0].reasons).toEqual(reasons);
    const list = await app.inject({ url: `${project}/findings?promise=${id}`, headers: auth(reader) });
    expect(list.json().items[0].matches[0].reasons).toEqual(reasons);
    expect((await send("  [redacted]  ", "legacy-excerpt")).json().matches[0].reasons).toEqual(reasons);
    for (const excerpt of ["   ", "x".repeat(121), "line one\nline two", "  ```ts", "~~~js", "@@ -1 +1 @@"]) {
      expect((await send(excerpt)).statusCode).toBe(400);
    }
  });

  it("configures Postgres statement and idle transaction timeouts on the runtime pool", async () => {
    const connectionString = new URL(databaseUrl!);
    const pool = new Pool({ connectionString: connectionString.href, ...db.runtimeTimeouts({
      DIVINA_DB_STATEMENT_TIMEOUT_MS: "3210", DIVINA_DB_IDLE_TRANSACTION_TIMEOUT_MS: "4560",
    }) });
    pool.on("error", ignorePoolError);
    try {
      expect((await pool.query("show statement_timeout")).rows[0]).toEqual({ statement_timeout: "3210ms" });
      expect((await pool.query("show idle_in_transaction_session_timeout")).rows[0])
        .toEqual({ idle_in_transaction_session_timeout: "4560ms" });
    } finally {
      await pool.end();
    }
  });

  it("releases the database connection and job lock before webhook delivery", async () => {
    const id = "notify-unlocked";
    const headers = auth(tenant.token);
    expect((await app.inject({ method: "POST", url: project + "/promises", headers, payload: validRecord(id) })).statusCode).toBe(201);
    const requestToken = await issueToken(owner, tenant.orgId, tenant.projectId, ["approvals:request"]);
    const routing = project + "/approval-routing";
    expect((await app.inject({ method: "PUT", url: routing + "/webhook-secret", headers: auth(userSession),
      payload: { secret: randomBytes(32).toString("base64url") } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PUT", url: routing, headers: auth(userSession),
      payload: { owner: null, webhookUrl: "https://hooks.example.test/approval" } })).statusCode).toBe(200);
    const approval = await app.inject({ method: "POST", url: "/v1/orgs/acme/approvals", headers: auth(requestToken), payload: {
      project: "web", promiseId: id, kind: "promise_change", summary: "Review this promise",
      prUrl: "https://github.com/acme/web/pull/1",
    } });
    expect(approval.statusCode, approval.body).toBe(202);
    const deliveries: string[] = [];
    await runApprovalMaintenance(runtime, {
      async send(message) {
        expect(runtime.idleCount).toBe(1);
        const { rowCount } = await owner.query("select from approval_webhook_jobs where id = $1 for update nowait", [message.id]);
        expect(rowCount).toBe(1);
        await runApprovalMaintenance(runtime, { async send() { throw new Error("Job claimed twice"); } });
        deliveries.push(message.id);
        return { result: "sent", httpStatus: 204 };
      },
    });
    expect(deliveries).toHaveLength(1);
    expect((await owner.query("select state from approval_webhook_jobs where id = $1", deliveries)).rows).toEqual([{ state: "sent" }]);
  });

  it("only records a sync baseline for a new Markdown export", async () => {
    const id = "sync-baseline";
    const headers = auth(tenant.token);
    expect((await app.inject({ method: "POST", url: project + "/promises", headers, payload: validRecord(id) })).statusCode).toBe(201);
    const url = project + "/export";
    const json = await app.inject({ url, headers });
    expect(json.statusCode).toBe(200);
    const snapshotCount = async () => (await owner.query(
      "select count(*)::int as total from sync_baselines where project_id = $1",
      [tenant.projectId],
    )).rows[0].total;
    expect(await snapshotCount()).toBe(0);
    const markdown = await app.inject({ url, headers: { ...headers, accept: "text/markdown" } });
    expect(markdown.statusCode).toBe(200);
    expect(markdown.headers["x-divina-base-hash"]).toBe(json.headers["x-divina-base-hash"]);
    expect(await snapshotCount()).toBe(1);
    expect((await app.inject({ url, headers: { ...headers, accept: "text/markdown", "if-none-match": String(markdown.headers.etag) }
    })).statusCode).toBe(304);
    expect(await snapshotCount()).toBe(1);
  });

  it("serializes creation at the configured per-project promise limit", async () => {
    const capped = await bootstrap(owner, "capped", "web", ["admin", "promises:write"]);
    await owner.query("update projects set promise_limit = 1 where id = $1", [capped.projectId]);
    const url = "/v1/orgs/capped/projects/web/promises";
    const responses = await Promise.all(["first", "second"].map((id) => app.inject({
      method: "POST", url, headers: auth(capped.token), payload: validRecord(id),
    })));
    expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    expect(responses.find((response) => response.statusCode === 409)?.json().code).toBe("project_promise_limit");
    const written = responses.find((response) => response.statusCode === 201)!.json().id;
    expect((await app.inject({ method: "PUT", url: url + "/" + written,
      headers: auth(capped.token), payload: validRecord(written) })).statusCode).toBe(200);
  });

  it("prunes expired replay keys and sync snapshots in the maintenance loop", async () => {
    const expired = await bootstrap(owner, "retention", "web", ["admin", "promises:write"]);
    const tokenId = expired.token.split(".")[0]!.slice(4);
    await owner.query(`insert into idempotency_keys (org_id, project_id, token_id, key, request_hash, created_at)
      select $1, $2, $3, k, decode(repeat('00',32), 'hex'), now() - age from (values
        ('old-key', interval '31 days'), ('new-key', interval '29 days'),
        (' sync-base:old', interval '91 days'), (' sync-base:new', interval '31 days')) x(k, age)`,
    [expired.orgId, expired.projectId, tokenId]);
    await owner.query(`insert into check_idempotency_keys (org_id, token_id, operation, key, request_hash, created_at)
      values ($1,$2,'finding','old',decode(repeat('00',32), 'hex'),now() - interval '31 days')`, [expired.orgId, tokenId]);
    await owner.query(`insert into approval_idempotency_keys (org_id, actor, operation, key, request_hash, created_at)
      values ($1,'system:fixture','approval','old',decode(repeat('00',32), 'hex'),now() - interval '31 days')`, [expired.orgId]);
    await runApprovalMaintenance(runtime, { async send() { throw new Error("Unexpected delivery"); } }, true);
    expect((await owner.query("select key from idempotency_keys where org_id = $1 order by key collate \"C\"", [expired.orgId]))
      .rows.map(({ key }) => key)).toEqual([" sync-base:new", "new-key"]);
    for (const table of ["check_idempotency_keys", "approval_idempotency_keys"]) {
      expect((await owner.query(`select from ${table} where org_id = $1`, [expired.orgId])).rowCount).toBe(0);
    }
  });

  it("audits candidate edits, confirmations, and rejections with the authenticated actor", async () => {
    const { rows: [source] } = await owner.query(`insert into source_documents (org_id, project_id, kind, import_kind, title, sha256)
      values ($1, $2, 'terms', 'terms', 'Terms fixture', digest('Terms', 'sha256')) returning id`, [tenant.orgId, tenant.projectId]);
    const { rows: [job] } = await owner.query(`insert into imports (org_id, project_id, source_document_id, extractor, status)
      values ($1, $2, $3, 'manual', 'ready') returning id`, [tenant.orgId, tenant.projectId, source!.id]);
    const candidates: string[] = [];
    for (const slug of ["edited-candidate", "confirmed-candidate", "rejected-candidate"]) {
      const { rows: [candidate] } = await owner.query(`insert into import_candidates
        (org_id, project_id, source_document_id, import_id, proposed, quote, quote_start, quote_end)
        values ($1, $2, $3, $4, $5, 'Terms', 0, 5) returning id`,
      [tenant.orgId, tenant.projectId, source!.id, job!.id, JSON.stringify(validRecord(slug))]);
      candidates.push(candidate!.id);
    }
    const [edited, confirmed, rejected] = candidates;
    const headers = auth(tenant.token);
    const send = (method: "PATCH" | "POST", path: string, payload: object) =>
      app.inject({ method, url: project + "/candidates/" + path, headers, payload });
    expect((await send("PATCH", edited!, { promise: "Edited promise." })).statusCode).toBe(200);
    const confirm = await send("POST", confirmed + "/confirm", {});
    expect(confirm.statusCode, confirm.body).toBe(201);
    expect((await send("POST", rejected + "/reject", { reason: "A reviewer declined this candidate." })).statusCode).toBe(200);
    expect((await send("POST", rejected + "/reject", { reason: "A reviewer declined this candidate." })).statusCode).toBe(200);
    const events = await owner.query(`select actor_kind, actor_id, action, subject_id, data
      from audit_events where org_id = $1 and subject_id = any($2::text[]) order by seq`, [tenant.orgId, candidates]);
    expect(events.rows).toEqual(["edited", "confirmed", "rejected"].map((action, index) => expect.objectContaining({
      actor_kind: "token", actor_id: tenant.token.split(".")[0]!.slice(4), action: "candidate." + action,
      subject_id: candidates[index], data: expect.objectContaining({ projectId: tenant.projectId }),
    })));
    expect(JSON.stringify(events.rows)).not.toContain("A reviewer declined");
  });

  it("decodes suppressed project and org impact counts through HostedClient", async () => {
    const id = "impact-floor";
    const headers = auth(tenant.token);
    expect((await app.inject({ method: "POST", url: project + "/promises", headers, payload: validRecord(id) })).statusCode).toBe(201);
    await owner.query("update projects set impact_exposure = 'counts' where id = $1", [tenant.projectId]);
    await owner.query(`insert into accounts (org_id, external_ref, attributes)
      values ($1, 'impact-fixture', '{"contract_terms":{"days":7}}')`, [tenant.orgId]);
    const token = await issueToken(owner, tenant.orgId, null, ["impact:read"]);
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = new HostedClient({ url, org: "acme", project: "web", token });
    const suppressed = (floor: number) => ({ mode: "counts", promises: [{
      id, accounts: { inScope: `<${floor}` }, conflicting: { count: `<${floor}` }, warnings: [],
    }] });
    expect(await client.getImpact([id])).toEqual(suppressed(5));
    expect(await client.getOrgImpact([id])).toEqual(suppressed(5));
    await owner.query("update projects set impact_count_floor = 2 where id = $1", [tenant.projectId]);
    expect(await client.previewOrgImpact({ promiseIds: [id], proposed: { [id]: { days: 14 } } })).toEqual(suppressed(2));
  });

  it("validates proposed value keys and meters each token and promise independently across server instances", async () => {
    const ids = ["impact-budget", "separate-budget"];
    for (const id of ids) {
      expect((await app.inject({ method: "POST", url: project + "/promises",
        headers: auth(tenant.token), payload: validRecord(id) })).statusCode).toBe(201);
    }
    const token = await issueToken(owner, tenant.orgId, null, ["impact:read"]);
    const otherToken = await issueToken(owner, tenant.orgId, null, ["impact:read"]);
    const preview = (id: string, credential = token, key = "days", server = app) => server.inject({
      method: "POST", url: "/v1/orgs/acme/impact", headers: auth(credential),
      payload: { promiseIds: [id], proposed: { [id]: { [key]: 14 } } },
    });
    const [first, second] = ids as [string, string];
    expect((await preview(first, token, "undeclared")).statusCode).toBe(400);
    for (let attempt = 0; attempt < 20; attempt++) expect((await preview(first)).statusCode).toBe(200);
    const sibling = await buildServer(runtime, { logger: false });
    try {
      const limited = await preview(first, token, "days", sibling);
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    } finally {
      await sibling.close();
    }
    expect((await preview(second)).statusCode).toBe(200);
    expect((await preview(first, otherToken)).statusCode).toBe(200);
    await db.transaction(runtime, async (tx) => {
      await db.setTenant(tx, randomUUID());
      expect((await tx.query("select from impact_preview_budget")).rowCount).toBe(0);
    }, true);
  });

  it("stores webhook signing secrets as authenticated ciphertext", async () => {
    const secret = randomBytes(32);
    const route = project + "/approval-routing/webhook-secret";
    const request = () => app.inject({ method: "PUT", url: route, headers: auth(userSession),
      payload: { secret: secret.toString("base64url") } });
    expect((await request()).json()).toEqual({ configured: true });
    const stored = async () => (await owner.query<{ secret: Buffer }>(
      "select secret from approval_webhook_secrets where org_id = $1 and project_id = $2", [tenant.orgId, tenant.projectId],
    )).rows[0]!.secret;
    const ciphertext = await stored();
    expect(ciphertext).toHaveLength(61);
    expect(ciphertext.includes(secret)).toBe(false);
    expect((await request()).json()).toEqual({ configured: true });
    expect(await stored()).toEqual(ciphertext);
  });

  it("signs the timestamp, delivery ID, and exact webhook payload under v1", async () => {
    const secret = randomBytes(32);
    const id = randomUUID();
    let headers: Record<string, string> = {};
    let body = Buffer.alloc(0);
    const notifier = new WebhookNotifier(async () => ["93.184.216.34"], async (_url, _ip, bytes, sent) => {
      headers = sent;
      body = Buffer.from(bytes);
      return 204;
    });
    const payload = { event: "requested", summary: "Review" };
    expect(await notifier.send({ id, target: "https://hooks.example.test/approval", secret, payload }))
      .toEqual({ result: "sent", httpStatus: 204 });
    expect(headers["x-divina-delivery"]).toBe(id);
    expect(body.toString()).toBe(JSON.stringify(payload));
    const versioned = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(headers["x-divina-signature"] ?? "");
    expect(versioned).not.toBeNull();
    const [, timestamp, signature] = versioned!;
    expect(Math.abs(Number(timestamp) - Date.now() / 1000)).toBeLessThan(5);
    expect(signature).toBe(createHmac("sha256", secret).update(`${timestamp}.${id}.`).update(body).digest("hex"));
  });

  it("adds security headers and records sanitized 5xx logs", async () => {
    const logs: string[] = [];
    const logging = await buildServer(runtime, {
      logger: { level: "info", stream: { write: (line: string) => logs.push(line) } },
      trustProxy: ["127.0.0.1"],
    });
    const marker = "private application body";
    logging.get("/test-error", async () => { throw new Error(marker + tenant.token); });
    try {
      const result = await logging.inject({ url: "/test-error", remoteAddress: "127.0.0.1",
        headers: { ...auth(tenant.token), "x-forwarded-proto": "https" } });
      expect(result.statusCode).toBe(500);
      expect(result.headers).toMatchObject({ "x-content-type-options": "nosniff", "x-frame-options": "DENY",
        "referrer-policy": "no-referrer", "strict-transport-security": "max-age=31536000", "x-divina-format": "0" });
      expect(result.headers["x-divina-server-version"]).toBeUndefined();
      expect(logs.map((line) => JSON.parse(line))).toContainEqual(expect.objectContaining({
        level: 50, status: 500, requestId: expect.any(String),
      }));
      expect(logs.join("")).not.toContain(marker);
      expect(logs.join("")).not.toContain(tenant.token);
    } finally {
      await logging.close();
    }
  });

  it("updates token usage on reads at most once per five minutes", async () => {
    const token = await issueToken(owner, tenant.orgId, tenant.projectId, ["promises:read"]);
    const tokenId = token.split(".")[0]!.slice(4);
    const lastUsed = async () => (await owner.query<{ last_used_at: Date | null }>(
      "select last_used_at from api_tokens where id = $1", [tokenId],
    )).rows[0]!.last_used_at;
    const read = () => app.inject({ url: project + "/promises", headers: auth(token) });
    expect(await lastUsed()).toBeNull();
    expect((await read()).statusCode).toBe(200);
    const first = await lastUsed();
    expect(first).toBeInstanceOf(Date);
    await owner.query("update api_tokens set last_used_at = now() - interval '1 minute' where id = $1", [tokenId]);
    const recent = await lastUsed();
    expect((await read()).statusCode).toBe(200);
    expect(await lastUsed()).toEqual(recent);
    await owner.query("update api_tokens set last_used_at = now() - interval '6 minutes' where id = $1", [tokenId]);
    expect((await read()).statusCode).toBe(200);
    expect((await lastUsed())!.getTime()).toBeGreaterThan(recent!.getTime());
  });
});
