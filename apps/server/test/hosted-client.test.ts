import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { HostedClient, HostedError, resolveConfig } from "@divina/remote-store";
import type { PromiseRecord } from "@divina/spec";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runApprovalMaintenance } from "../src/approvals.js";
import { bootstrap, issueToken } from "../src/bootstrap.js";
import { migrate } from "../src/migrate.js";
import { WebhookNotifier } from "../src/notify.js";
import { buildServer } from "../src/server.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for HostedClient tests in CI");
if (!databaseUrl) console.warn("Skipping HostedClient integration tests because DATABASE_URL is unset");

// Forced database teardown can terminate an idle client.
const ignorePoolError = (): void => {};

describe.skipIf(!databaseUrl)("HostedClient against the hosted server and PostgreSQL", () => {
  const suffix = randomBytes(6).toString("hex");
  const database = "divina_client_" + suffix;
  const role = "divina_client_app_" + suffix;
  let control: Pool;
  let owner: Pool;
  let runtime: Pool;
  let server: Awaited<ReturnType<typeof buildServer>>;
  let agent: HostedClient;
  let orgImpact: HostedClient;
  let admin: HostedClient;
  let requesterSession: HostedClient;
  let orgId: string;
  let projectId: string;

  const fixture: PromiseRecord = {
    id: "refund-window-annual", promise: "Annual refunds are available for 30 days.", source: "Terms §4",
    severity: "review", owner: "legal", value: { refund_window_days: 30 }, scope: { plan: "annual" },
    anchors: { files: ["src/refund.ts"], confirmed: false },
  };
  const id = fixture.id;
  const prUrl = "https://github.com/acme/web/pull/12";

  async function createAdminSession() {
    const user = randomUUID();
    const bearer = "dvs_" + orgId + "." + randomBytes(32).toString("base64url");
    await owner.query("insert into users (id, email) values ($1, $2)", [user, user + "@example.test"]);
    await owner.query("insert into memberships values ($1, $2, 'admin')", [orgId, user]);
    await owner.query(
      "insert into approval_sessions (org_id, user_id, secret_hash, expires_at) values ($1, $2, $3, now() + interval '1 hour')",
      [orgId, user, createHash("sha256").update(bearer).digest()],
    );
    return { bearer, user };
  }

  beforeAll(async () => {
    vi.stubEnv("DIVINA_WEBHOOK_ENCRYPTION_KEY", randomBytes(32).toString("base64url"));
    const connection = new URL(databaseUrl!);
    const password = randomBytes(24).toString("hex");
    control = new Pool({ connectionString: connection.href });
    control.on("error", ignorePoolError);
    await control.query("create database " + database);
    await control.query("create role " + role + " login password '" + password + "'");
    connection.pathname = "/" + database;
    owner = new Pool({ connectionString: connection.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await owner.query([
      "grant usage on schema public to " + role,
      "grant select on orgs, projects, api_tokens, promise_sources, promises, promise_revisions, promise_anchors, " +
        "idempotency_keys, owner_routes, accounts, promise_account_scope, findings, finding_matches, " +
        "check_idempotency_keys, approvals, approval_decisions, approval_sessions, memberships, groups, group_members, " +
        "project_owner_routes, approval_webhook_secrets, approval_idempotency_keys, approval_webhook_jobs, " +
        "approval_webhook_attempts, audit_events, audit_heads to " + role,
      "grant insert on promises, promise_revisions, promise_anchors, idempotency_keys, audit_events, accounts, " +
        "findings, finding_matches, check_idempotency_keys, approvals, approval_decisions, approval_idempotency_keys, " +
        "approval_webhook_jobs, approval_webhook_attempts to " + role,
      "grant usage on sequence audit_events_seq_seq to " + role,
      "grant update (current_rev) on promises to " + role,
      "grant update (response) on idempotency_keys, check_idempotency_keys, approval_idempotency_keys to " + role,
      "grant update (display_name, attributes, synced_at) on accounts to " + role,
      "grant update (status, outcome, decider_role, resolved_at, exception_expires_at, exception_expired_at) on approvals to " + role,
      "grant insert, update, delete on project_owner_routes to " + role,
      "grant insert, update on approval_webhook_secrets to " + role,
      "grant select, insert on impact_preview_budget to " + role,
      "grant update (used) on impact_preview_budget to " + role,
      "grant update (state, due_at) on approval_webhook_jobs to " + role,
    ].join("; "));
    connection.username = role;
    connection.password = password;
    runtime = new Pool({ connectionString: connection.href });
    runtime.on("error", ignorePoolError);

    const tenant = await bootstrap(owner, "acme", "web", [
      "promises:read", "sync:write", "findings:read", "findings:write", "impact:read", "approvals:request",
    ]);
    ({ orgId, projectId } = tenant);
    const requester = await createAdminSession();
    await owner.query("update api_tokens set created_by = $1 where id = $2", [requester.user, tenant.token.split(".")[0]!.slice(4)]);
    const operator = await createAdminSession();
    const adminToken = await issueToken(owner, orgId, null, ["admin", "promises:write", "impact:read"]);

    server = await buildServer(runtime, { logger: false });
    const url = await server.listen({ host: "127.0.0.1", port: 0 });
    const config = resolveConfig({
      DIVINA_STORE: "remote", DIVINA_URL: url, DIVINA_ORG: "acme", DIVINA_PROJECT: "web", DIVINA_TOKEN: tenant.token,
    });
    if (config.store !== "remote") throw new Error("Expected remote configuration");
    agent = new HostedClient(config.remote);
    orgImpact = new HostedClient({ ...config.remote, token: adminToken });
    admin = new HostedClient({ ...config.remote, token: operator.bearer });
    requesterSession = new HostedClient({ ...config.remote, token: requester.bearer });
    expect(await orgImpact.publishPromise(fixture)).toMatchObject({ id, meta: { rev: 1 } });
  }, 20_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await server?.close();
    await runtime?.end();
    await owner?.end();
    if (control) {
      try {
        await control.query("drop database if exists " + database + " with (force)");
        await control.query("drop role if exists " + role);
      } finally {
        await control.end();
      }
    }
  });

  it("round-trips Markdown and anchors, and maps known and unknown stale bases", async () => {
    expect(await agent.listPromises({ severity: "review" })).toMatchObject({ items: [{ id }], nextCursor: null });
    const { markdown, baseHash } = await agent.exportPromises();
    const unchanged = await agent.syncImport(markdown, baseHash);
    expect(unchanged).toMatchObject({ status: "unchanged", stale: false, items: [{ id, anchorRevision: 1 }] });

    const editedAnchors = markdown.replace("src/refund.ts", "src/billing/refund.ts").replace("confirmed: false", "confirmed: true");
    expect(await agent.syncImport(editedAnchors, baseHash, { repoSha: "a".repeat(40), confirmedBy: "Repo reviewer" }))
      .toMatchObject({ status: "updated", baseHash, items: [{ id, anchorRevision: 2 }] });
    const current = await agent.getPromise(id);
    expect(current).toMatchObject({ anchorRevision: 2, anchors: { files: ["src/billing/refund.ts"], confirmed: true } });
    expect(await agent.putAnchors(id, { files: ["src/refunds/**"] }, current.anchorRevision))
      .toEqual({ id, anchors: { files: ["src/refunds/**"] }, revision: 3 });
    await expect(agent.putAnchors(id, null, current.anchorRevision))
      .rejects.toMatchObject({ status: 412, code: "anchor_revision_mismatch", anchorRevision: 3 });

    expect(await orgImpact.replacePromise({ ...fixture, promise: "Annual refunds apply for 30 days." }))
      .toMatchObject({ id, meta: { rev: 2 } });
    const staleEdit = editedAnchors.replace(fixture.promise, "Annual refunds are available for 60 days.");
    const conflict = await agent.syncImport(staleEdit, baseHash);
    expect(conflict).toMatchObject({
      status: "conflict", stale: true, changedOnServer: [id],
      items: [{ id, status: "conflict", fields: { promise: {
        server: "Annual refunds apply for 30 days.", repo: "Annual refunds are available for 60 days.",
      } }, approvalId: expect.any(String) }],
    });
    const unknownBase = agent.syncImport(markdown, "0".repeat(64));
    await expect(unknownBase).rejects.toBeInstanceOf(HostedError);
    await expect(unknownBase).rejects.toMatchObject({ status: 409, code: "unknown_base_hash", baseHash: conflict.baseHash });
    expect((await agent.getPromise(id)).promise).toBe("Annual refunds apply for 30 days.");
  });

  it("returns counts or a link for findings and impact, with stable finding replay", async () => {
    expect(await orgImpact.importAccounts("id,display_name,plan,term.refund_window_days\nprivate-id,Private Name,annual,45\n"))
      .toEqual({ imported: 1 });
    expect(await agent.getImpact([id])).toEqual({
      mode: "link-only", url: "/v1/orgs/acme/impact?promises=" + id,
    });
    await owner.query("update projects set impact_exposure = 'counts', impact_count_floor = 0 where id = $1", [projectId]);

    const expected = {
      mode: "counts", promises: [{ id, accounts: { inScope: 1 }, conflicting: { count: 1 }, warnings: [] }],
    };
    expect(await agent.getImpact([id])).toEqual(expected);
    expect(await orgImpact.getOrgImpact([id])).toEqual(expected);
    expect(await orgImpact.previewOrgImpact({ promiseIds: [id], proposed: { [id]: { refund_window_days: 45 } } }))
      .toEqual({ ...expected, promises: [{ ...expected.promises[0], conflicting: { count: 0 } }] });
    const request = {
      repo: "acme/web", prRef: "acme/web#12", via: "action", severity: "review",
      verdict: "Check the refund terms.",
      matches: [{ promiseId: id, reasons: [{ kind: "file", path: "src/refund.ts", anchor: "src/refund.ts" }] }],
    } as const;
    const options = { idempotencyKey: "build-12" };
    const finding = await agent.reportFinding(request, options);
    expect(await agent.reportFinding(request, options)).toEqual(finding);
    expect(await agent.getFinding(finding.id)).toEqual(finding);
    const findings = await agent.listFindings({ prRef: request.prRef, limit: 1 });
    expect(findings).toEqual({ items: [finding], nextCursor: null });
    expect(finding.impact).toEqual(expected);
    expect(JSON.stringify(findings)).not.toMatch(/private-id|Private Name|display_name|external_ref|contract_terms/);
  });

  it("enforces decision credentials and returns human status, routing and audit", async () => {
    const defaultRoute = { owner: null, groupId: null, requiredDecisions: 1, webhookUrl: null };
    expect(await admin.setApprovalWebhookSecret(randomBytes(32).toString("base64url"))).toEqual({ configured: true });
    expect(await admin.putApprovalRouting({ owner: null })).toEqual(defaultRoute);
    expect(await admin.listApprovalRouting()).toEqual({ items: [defaultRoute] });
    const pending = await agent.requestDecision({ promiseId: id, summary: "Review refund terms.", prUrl });
    expect(pending).toMatchObject({ state: "pending", routedRole: "admin" });
    expect(await agent.getDecisionStatus(pending.id)).toEqual(pending);
    expect(await admin.listDecisions({ status: "pending" })).toMatchObject({ items: [{ id: pending.id }], nextCursor: null });

    const decision = { decision: "reject", note: "Keep the published promise." } as const;
    await expect(agent.decide(pending.id, decision)).rejects.toMatchObject({ status: 403, code: "human_required" });
    await expect(requesterSession.decide(pending.id, decision)).rejects.toMatchObject({ status: 403, code: "approver_forbidden" });
    expect(await admin.decide(pending.id, decision)).toMatchObject({ state: "rejected", decision: "reject" });
    expect(await agent.getDecisionStatus(pending.id)).not.toHaveProperty("decisions");
    expect(await admin.getDecisionDetail(pending.id)).toMatchObject({ decisions: [{ note: decision.note }] });

    const exception = await agent.requestDecision({ promiseId: id, summary: "Request a temporary waiver.", prUrl, kind: "exception" });
    expect(await agent.withdrawDecision(exception.id)).toMatchObject({ state: "withdrawn" });
    expect(await admin.deleteApprovalRouting(null)).toEqual({ owner: null });
    const events = await admin.exportAudit();
    expect(events.some(({ action }) => action === "approval.requested")).toBe(true);
    for (const event of events) {
      expect(createHash("sha256").update(Buffer.from(event.prevHash ?? "", "hex")).update(event.canonical).digest("hex"))
        .toBe(event.hash);
    }
    expect(await admin.exportAuditCsv()).toContain("approval.requested");
    expect(await admin.verifyAudit()).toEqual({ valid: true });
  });

  it("decodes suppressed impact at the default floor", async () => {
    await owner.query("update projects set impact_exposure = 'counts', impact_count_floor = default where id = $1", [projectId]);
    const expected = {
      mode: "counts", promises: [{ id, accounts: { inScope: "<5" }, conflicting: { count: "<5" }, warnings: [] }],
    };
    expect(await agent.getImpact([id])).toEqual(expected);
    expect(await orgImpact.getOrgImpact([id])).toEqual(expected);
    expect(await orgImpact.previewOrgImpact({ promiseIds: [id], proposed: { [id]: { refund_window_days: 45 } } }))
      .toEqual(expected);
  });

  it("configures a signing key and requests a decision whose webhook carries a v1 signature", async () => {
    const secret = randomBytes(32);
    const target = "https://hooks.example.test/approval";
    expect(await admin.setApprovalWebhookSecret(secret.toString("base64url"))).toEqual({ configured: true });
    expect(await admin.putApprovalRouting({ owner: null, webhookUrl: target })).toMatchObject({ webhookUrl: target });
    const approval = await agent.requestDecision({
      promiseId: id, summary: "Review this webhook delivery.", prUrl: "https://github.com/acme/web/pull/13",
    });
    await owner.query("grant execute on function approval_maintenance_orgs() to " + role);
    const deliveries: { target: string; body: Buffer; headers: Record<string, string> }[] = [];
    const notifier = new WebhookNotifier(async () => ["93.184.216.34"], async (destination, _address, body, headers) => {
      deliveries.push({ target: destination.href, body, headers });
      return 204;
    });
    await runApprovalMaintenance(runtime, notifier);
    expect(deliveries).toHaveLength(1);
    const [delivery] = deliveries;
    expect(delivery!.target).toBe(target);
    const { body, headers } = delivery!;
    expect(JSON.parse(body.toString())).toMatchObject({ event: "requested", approvalId: approval.id });
    expect(headers["x-divina-delivery"]).toMatch(/^[a-f0-9-]{36}$/);
    const signature = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(headers["x-divina-signature"] ?? "");
    expect(signature).not.toBeNull();
    expect(Math.abs(Number(signature![1]) - Date.now() / 1000)).toBeLessThanOrEqual(300);
    expect(signature![2]).toBe(createHmac("sha256", secret)
      .update(`${signature![1]}.${headers["x-divina-delivery"]}.`).update(body).digest("hex"));
  });
});
