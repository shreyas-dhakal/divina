import { createHash, randomBytes, randomUUID } from "node:crypto";
import { parsePromisesMarkdown, type PromiseRecord } from "@getdivina/spec";
import { Pool } from "pg";
import { humanSession } from "./human.js";
// Dropping the throwaway database in teardown terminates connected clients; without an
// error listener pg re-throws that as an unhandled error (flaky on CI, see PR #25).
const ignorePoolError = (): void => {};

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrap, issueToken } from "../src/bootstrap.js";
import { setTenant, transaction } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { installRuntimeGrants } from "./runtime-grants.js";
import { prepareExport } from "../src/sync.js";
import { buildServer } from "../src/server.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for server tests in CI");
if (!databaseUrl) console.warn("Skipping sync integration tests because DATABASE_URL is unset");

const fixture: PromiseRecord = {
  id: "refund", promise: "Refunds within 30 days", source: "Terms §4", severity: "block",
  owner: "legal", value: { days: 30 }, anchors: { files: ["src/refund.ts"], confirmed: false },
};
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe.skipIf(!databaseUrl)("project sync with PostgreSQL", () => {
  const suffix = randomBytes(6).toString("hex");
  const database = `divina_sync_${suffix}`;
  const role = `divina_app_${suffix}`;
  let control: Pool;
  let owner: Pool;
  let runtime: Pool;
  let server: Awaited<ReturnType<typeof buildServer>>;
  let tenant: Awaited<ReturnType<typeof bootstrap>>;
  let foreign: Awaited<ReturnType<typeof bootstrap>>;
  let reader: string;
  let writer: string;
  let operator: string; // human sessions: operator writes (F-05)
  let foreignOperator: string;
  let sync: string;
  let path: string;
  let foreignPath: string;

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    control = new Pool({ connectionString: url.href });
    control.on("error", ignorePoolError);
    const password = randomBytes(32).toString("hex");
    await control.query(`create database ${database}`);
    await control.query(`create role ${role} login password '${password}'`);
    url.pathname = `/${database}`;
    owner = new Pool({ connectionString: url.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await installRuntimeGrants(owner, role);
    url.username = role;
    url.password = password;
    runtime = new Pool({ connectionString: url.href });
    runtime.on("error", ignorePoolError);
    server = await buildServer(runtime, { logger: false });
  }, 20_000);

  beforeEach(async () => {
    const example = randomBytes(6).toString("hex");
    const org = `sync-${example}`;
    const otherOrg = `other-${example}`;
    path = `/v1/orgs/${org}/projects/web`;
    foreignPath = `/v1/orgs/${otherOrg}/projects/web`;
    tenant = await bootstrap(owner, org, "web", ["promises:read", "promises:write", "admin"]);
    foreign = await bootstrap(owner, otherOrg, "web", ["promises:read", "promises:write", "admin", "sync:write"]);
    reader = await issueToken(owner, tenant.orgId, tenant.projectId, ["promises:read"]);
    writer = await issueToken(owner, tenant.orgId, tenant.projectId, ["promises:write"]);
    sync = await issueToken(owner, tenant.orgId, tenant.projectId, ["sync:write"]);
    operator = await humanSession(owner, tenant.orgId, "editor");
    foreignOperator = await humanSession(owner, foreign.orgId, "admin");
    for (const [target, token, record] of [
      [path, operator, fixture],
      [foreignPath, foreignOperator, { ...fixture, id: "foreign-only" }],
    ] as const) {
      const response = await server.inject({ method: "POST", url: `${target}/promises`, headers: auth(token), payload: record });
      expect(response.statusCode, response.body).toBe(201);
    }
  });

  afterAll(async () => {
    await server?.close();
    await runtime?.end();
    await owner?.end();
    if (control) {
      try {
        await control.query(`drop database if exists ${database} with (force)`);
        await control.query(`drop role if exists ${role}`);
      } finally {
        await control.end();
      }
    }
  });

  async function exportMarkdown(target = path, token = reader) {
    const response = await server.inject({ url: `${target}/export`, headers: { ...auth(token), accept: "text/markdown" } });
    expect(response.statusCode, response.body).toBe(200);
    const baseHash = response.headers["x-divina-base-hash"] as string;
    expect(baseHash).toMatch(/^[a-f0-9]{64}$/);
    return { markdown: response.body, baseHash };
  }

  function push(payload: object, token = sync, target = path, headers = {}) {
    return server.inject({ method: "POST", url: `${target}/sync/import`, headers: { ...auth(token), ...headers }, payload });
  }

  async function session(orgId: string, role: "admin" | "approver", groupId?: string) {
    const userId = randomUUID();
    const token = `dvs_${orgId}.${randomBytes(32).toString("base64url")}`;
    await owner.query("insert into users (id, email) values ($1, $2)", [userId, `${userId}@example.test`]);
    await owner.query("insert into memberships values ($1, $2, $3)", [orgId, userId, role]);
    if (groupId) await owner.query("insert into group_members values ($1, $2, $3)", [orgId, groupId, userId]);
    await owner.query(`insert into approval_sessions (org_id, user_id, secret_hash, expires_at)
      values ($1, $2, $3, now() + interval '1 hour')`, [orgId, userId, createHash("sha256").update(token).digest()]);
    return { userId, token };
  }

  const approvalBase = () => path.split("/projects/")[0] + "/approvals";
  const decide = (id: string, token: string, payload: object, key?: string) => server.inject({
    method: "POST", url: `${approvalBase()}/${id}/decision`, payload,
    headers: { ...auth(token), ...(key ? { "idempotency-key": key } : {}) },
  });

  async function requestEdit(change: Partial<PromiseRecord>) {
    const exported = await exportMarkdown();
    const current = (await server.inject({ url: `${path}/promises/refund`, headers: auth(reader) })).json();
    const markdown = prepareExport(tenant.projectId, [{ ...current, ...change }]).markdown();
    const result = await push({ ...exported, markdown });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().items[0].status).toBe("conflict");
    return result.json().items[0].approvalId as string;
  }

  async function routeToLegal(requiredDecisions = 1) {
    const { rows: [{ id }] } = await owner.query("insert into groups (org_id, name) values ($1, 'Legal') returning id", [tenant.orgId]);
    const admin = await session(tenant.orgId, "admin");
    const res = await server.inject({ method: "PUT", url: `${path}/approval-routing`, headers: auth(admin.token),
      payload: { owner: "legal", groupId: id, requiredDecisions } });
    expect(res.statusCode, res.body).toBe(200);
    return id as string;
  }

  function setAnchors(anchors: PromiseRecord["anchors"], revision: number, token = sync, target = path, id = fixture.id) {
    return server.inject({
      method: "PUT", url: `${target}/promises/${id}/anchors`,
      headers: { ...auth(token), "if-match": `"${revision}"` }, payload: { anchors },
    });
  }

  it("round-trips an export across tokens without writing an anchor revision", async () => {
    const exported = await exportMarkdown();
    expect(exported.markdown).toMatch(/<!-- divina:sync rev=1 base=[a-f0-9]+ -->/);
    expect(parsePromisesMarkdown(exported.markdown)).toEqual({ promises: [fixture], errors: [] });
    const response = await server.inject({
      method: "POST", url: `${path}/sync/import`, payload: exported.markdown,
      headers: { ...auth(sync), "content-type": "text/markdown", "x-divina-base-hash": exported.baseHash },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "unchanged", baseHash: exported.baseHash, changedOnServer: [],
      items: [{ id: fixture.id, status: "unchanged", anchorRevision: 1 }],
    });
    expect((await owner.query("select rev from promise_anchors where org_id = $1", [tenant.orgId])).rows).toEqual([{ rev: 1 }]);
  });

  it("applies repo anchors and confirmation provenance without changing the business revision", async () => {
    const exported = await exportMarkdown();
    const repoSha = "a".repeat(40);
    const response = await push({
      ...exported, markdown: exported.markdown.replace("src/refund.ts", "src/billing.ts").replace("confirmed: false", "confirmed: true"),
      repoSha, confirmedBy: "Developer",
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      baseHash: exported.baseHash, items: [{ id: fixture.id, status: "updated", anchorRevision: 2 }],
    });
    const record = await server.inject({ url: `${path}/promises/refund`, headers: auth(reader) });
    expect(record.json()).toMatchObject({ anchors: { files: ["src/billing.ts"], confirmed: true }, meta: { rev: 1 } });
    expect(record.headers["x-divina-anchor-revision"]).toBe("2");
    expect((await owner.query(
      "select confirmed_by, repo_sha from promise_anchors where org_id = $1 and rev = 2", [tenant.orgId],
    )).rows).toEqual([{ confirmed_by: "Developer", repo_sha: repoSha }]);
    expect((await owner.query(
      "select action, data from audit_events where org_id = $1 and action = 'anchors.confirmed'", [tenant.orgId],
    )).rows).toEqual([
      { action: "anchors.confirmed", data: expect.objectContaining({ repoSha, confirmedBy: "Developer", revision: 2 }) },
    ]);
  });

  it("records business edits once on concurrent idempotent requests and preserves the server value", async () => {
    await routeToLegal();
    const exported = await exportMarkdown();
    const payload = { ...exported, markdown: exported.markdown.replace("severity: block", "severity: review") };
    const headers = { "idempotency-key": "repo-edit" };
    const [first, retry] = await Promise.all([push(payload, sync, path, headers), push(payload, sync, path, headers)]);
    expect(first.statusCode, first.body).toBe(200);
    expect(retry.json()).toEqual(first.json());
    expect(first.json()).toMatchObject({
      status: "conflict", baseHash: exported.baseHash, items: [{
        id: fixture.id, status: "conflict", fields: { severity: { server: "block", repo: "review" } },
      }],
    });
    expect((await push(exported, sync, path, headers)).statusCode).toBe(409);
    expect((await owner.query(`select a.kind, a.proposed_change, g.name from approvals a
      join groups g on g.id = a.routed_group_id where a.org_id = $1`, [tenant.orgId])).rows).toEqual([
      { kind: "repo_edit", proposed_change: { severity: "review" }, name: "Legal" },
    ]);
    expect((await exportMarkdown()).markdown).toContain("severity: block");
  });

  it("routes repo edits to two distinct humans and applies exactly the proposed fields once", async () => {
    const groupId = await routeToLegal(2);
    const first = await session(tenant.orgId, "approver", groupId);
    const second = await session(tenant.orgId, "approver", groupId);
    const outsider = await session(tenant.orgId, "approver");
    const foreignAdmin = await session(foreign.orgId, "admin");
    const change = { promise: "Refunds within 14 days", value: { days: 14 }, scope: { plan: "annual" },
      source: "Updated terms", severity: "review", enforce: false, owner: "product" } as const;
    const id = await requestEdit(change);
    expect(await requestEdit(change)).toBe(id);
    const get = (token: string, url = `${approvalBase()}/${id}`) => server.inject({ url, headers: auth(token) });
    expect((await get(first.token)).json()).toMatchObject({ id, project: "web", promiseRevision: 1, kind: "repo_edit",
      prUrl: null, routedRole: "approver", requiredDecisions: 2, proposedChange: change });
    expect((await get(first.token, `${approvalBase()}?status=pending&kind=repo_edit`)).json().items).toMatchObject([{ id }]);
    expect((await get(first.token, `${approvalBase()}?kind=all`)).json().items).toMatchObject([{ id }]);
    expect((await get(outsider.token)).statusCode).toBe(404);
    expect((await get(foreignAdmin.token, `${foreignPath.split("/projects/")[0]}/approvals/${id}`)).statusCode).toBe(404);

    const vote = { decision: "approve", note: "Reviewed the repo edit", source: "Human approval citation" };
    expect((await decide(id, sync, vote)).statusCode).toBe(403);
    expect((await decide(id, outsider.token, vote)).statusCode).toBe(403);
    expect((await decide(id, first.token, { decision: "approve", note: vote.note })).statusCode).toBe(400);
    expect((await decide(id, first.token, vote)).json()).toMatchObject({ state: "pending" });
    expect((await decide(id, first.token, vote)).json()).toMatchObject({ code: "already_decided" });
    expect((await exportMarkdown()).markdown).toContain("severity: block");
    const approved = await decide(id, second.token, vote, "apply-edit");
    expect(approved.json()).toMatchObject({ state: "approved" });
    expect((await decide(id, second.token, vote, "apply-edit")).json()).toEqual(approved.json());
    expect(parsePromisesMarkdown((await exportMarkdown()).markdown).promises).toEqual([{ ...fixture, ...change }]);
    const audit = await owner.query(`select action, actor_id, data from audit_events where org_id = $1
      and (data->>'approvalId' = $2 or subject_id = $2 and action = 'approval.decided') order by seq`, [tenant.orgId, id]);
    expect(audit.rows).toMatchObject([
      { action: "promise.revised", actor_id: second.userId, data: { approvalId: id, rev: 2 } },
      { action: "approval.decided", actor_id: second.userId, data: { outcome: "approve" } },
    ]);
  });

  it("rejects stale edits without overwriting a newer server revision and audits rejection", async () => {
    const admin = await session(tenant.orgId, "admin");
    const old = await requestEdit({ value: { days: 14 } });
    const update = await server.inject({ method: "PUT", url: `${path}/promises/refund`, headers: auth(operator),
      payload: { ...fixture, value: { days: 45 } } });
    expect(update.statusCode, update.body).toBe(200);
    const stale = await decide(old, admin.token, { decision: "approve", note: "OK", source: "Policy" });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().code).toBe("approval_stale");
    const fresh = await requestEdit({ value: { days: 14 } });
    expect(fresh).not.toBe(old);
    const rejected = await decide(fresh, admin.token, { decision: "reject", note: "Keep the current value" });
    expect(rejected.json()).toMatchObject({ state: "rejected" });
    expect(parsePromisesMarkdown((await exportMarkdown()).markdown).promises[0]?.value).toEqual({ days: 45 });
    expect((await owner.query(`select actor_id, data from audit_events where org_id = $1 and subject_id = $2
      and action = 'approval.decided'`, [tenant.orgId, fresh])).rows).toMatchObject([
      { actor_id: admin.userId, data: { outcome: "reject" } },
    ]);
  });

  it("expires repo edits and opens a fresh approval on a later sync", async () => {
    const admin = await session(tenant.orgId, "admin");
    const change = { promise: "Different text" };
    const id = await requestEdit(change);
    await owner.query("update approvals set expires_at = now() - interval '1 second' where id = $1", [id]);
    expect((await server.inject({ url: `${approvalBase()}/${id}`, headers: auth(admin.token) })).json())
      .toMatchObject({ id, state: "expired" });
    expect((await decide(id, admin.token, { decision: "approve", note: "OK", source: "Policy" })).statusCode).toBe(409);
    expect(await requestEdit(change)).not.toBe(id);
  });

  it("reports changes since the old base and distinguishes server-only changes from repo edits", async () => {
    const exported = await exportMarkdown();
    const [current] = parsePromisesMarkdown(exported.markdown).promises;
    const update = await server.inject({
      method: "PUT", url: `${path}/promises/refund`, headers: auth(operator),
      payload: { ...current, promise: "Refunds within 45 days", value: { days: 45 } },
    });
    expect(update.statusCode, update.body).toBe(200);
    const unchanged = await push(exported);
    expect(unchanged.statusCode, unchanged.body).toBe(200);
    expect(unchanged.json()).toMatchObject({
      status: "unchanged", stale: true, changedOnServer: ["refund"], items: [{ status: "unchanged" }],
    });
    const proposed = await push({
      baseHash: exported.baseHash,
      promises: [{ ...current, value: { days: 14 }, anchors: { symbols: ["refundDays"] } }],
    });
    expect(proposed.statusCode, proposed.body).toBe(200);
    expect(proposed.json()).toMatchObject({
      status: "conflict", stale: true, changedOnServer: ["refund"],
      items: [{ anchorsUpdated: true, anchorRevision: 3, fields: { value: { server: { days: 45 }, repo: { days: 14 } } } }],
    });
    expect(Object.keys(proposed.json().items[0].fields)).toEqual(["value"]);
    expect(proposed.json().baseHash).toBe((await exportMarkdown()).baseHash);
    expect(proposed.json().baseHash).not.toBe(exported.baseHash);
  });

  it("gives the precise Markdown line for each parser error and writes nothing", async () => {
    const { baseHash } = await exportMarkdown();
    const response = await push({ baseHash, markdown: "# Promises\n\n## refund\n- promise: Refund\n- source: Terms\n- severity: urgent\n- severty: typo\n" });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.json().detail).toContain("PROMISES.md:6:");
    expect(response.json().detail).toContain("PROMISES.md:7:");
  });

  it("reports unknown IDs without publishing or opening an approval", async () => {
    const { baseHash } = await exportMarkdown();
    const response = await push({ baseHash, promises: [{ ...fixture, id: "new-id" }, { ...fixture, id: "foreign-only" }] });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().items).toEqual([{ id: "new-id", status: "unknown" }, { id: "foreign-only", status: "unknown" }]);
    expect((await owner.query("select id from promises where org_id = $1 and slug in ('new-id', 'foreign-only')", [tenant.orgId])).rows).toEqual([]);
    expect((await owner.query("select id from approvals where org_id = $1", [tenant.orgId])).rows).toEqual([]);
  });

  it("requires the current anchor revision for concurrent writes; a sync token or an editor session may write", async () => {
    const record = await server.inject({ url: `${path}/promises/refund`, headers: auth(reader) });
    const revision = Number(record.headers["x-divina-anchor-revision"]);
    const [first, second] = await Promise.all([
      setAnchors({ keys: ["refund_days"] }, revision),
      setAnchors({ keys: ["billing_days"] }, revision, operator),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 412]);
    const winner = first.statusCode === 200 ? first : second;
    expect(winner.headers.etag).toBe(`"${revision + 1}"`);
    expect(winner.json().revision).toBe(revision + 1);
    for (const token of [sync, operator]) {
      const repeat = await setAnchors(winner.json().anchors, revision + 1, token);
      expect(repeat.statusCode, repeat.body).toBe(200);
      expect(repeat.json()).toEqual(winner.json());
    }
  });

  it("refuses a promises:write or admin token for anchor replacement and promise edits", async () => {
    const revision = Number((await server.inject({ url: `${path}/promises/refund`, headers: auth(reader) }))
      .headers["x-divina-anchor-revision"]);
    for (const token of [writer, tenant.token]) {
      const anchors = await setAnchors({ keys: ["nope"] }, revision, token);
      expect(anchors.statusCode, anchors.body).toBe(403);
      expect(anchors.json().code).toBe("insufficient_scope"); // not a machine scope, not a person
    }
    expect((await setAnchors({ keys: ["nope"] }, revision, await humanSession(owner, tenant.orgId, "viewer"))).statusCode).toBe(403);
    expect((await setAnchors({ keys: ["nope"] }, revision, await humanSession(owner, tenant.orgId, "approver"))).statusCode).toBe(403);
  });

  it("replays a keyed anchor request even after the precondition revision has advanced", async () => {
    const request = (anchors: PromiseRecord["anchors"], ifMatch?: string) => server.inject({
      method: "PUT", url: `${path}/promises/refund/anchors`, payload: { anchors },
      headers: { ...auth(sync), "idempotency-key": "anchor-push", ...(ifMatch && { "if-match": ifMatch }) },
    });
    const anchors = { files: ["lib/refund.ts"] };
    expect((await request(anchors)).statusCode).toBe(428);
    const first = await request(anchors, '"1"');
    expect(first.statusCode, first.body).toBe(200);
    const retry = await request(anchors, '"1"');
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toEqual(first.json());
    expect((await request({ files: ["different.ts"] }, '"1"')).statusCode).toBe(409);
    expect((await owner.query("select max(rev) as rev from promise_anchors where org_id = $1", [tenant.orgId])).rows).toEqual([{ rev: 2 }]);
  });

  it("isolates routes, stored bases, approvals and audit history across organizations", async () => {
    const ours = await exportMarkdown();
    const seeded = await push({
      baseHash: ours.baseHash, promises: [{ ...fixture, severity: "review", anchors: { files: ["lib/refund.ts"], confirmed: true } }],
    });
    expect(seeded.statusCode, seeded.body).toBe(200);
    const exported = await exportMarkdown(foreignPath, foreign.token);
    expect((await push(exported, sync, foreignPath)).statusCode).toBe(403);
    expect((await setAnchors({}, 1, sync, foreignPath, "foreign-only")).statusCode).toBe(403);
    expect((await setAnchors({}, 1, sync, path, "foreign-only")).statusCode).toBe(404);
    const unrecognized = await push(exported);
    expect(unrecognized.statusCode, unrecognized.body).toBe(409);
    expect(unrecognized.json().code).toBe("unknown_base_hash");
    expect(unrecognized.headers["x-divina-base-hash"]).toBe((await exportMarkdown()).baseHash);
    for (const table of ["sync_baselines", "approvals"] as const) {
      expect((await owner.query(`select org_id from ${table} where org_id = $1`, [tenant.orgId])).rows).toHaveLength(1);
    }
    expect((await owner.query(
      "select org_id from audit_events where org_id = $1 and action = 'anchors.confirmed'", [tenant.orgId],
    )).rows).toHaveLength(1);
    await transaction(runtime, async (client) => {
      await setTenant(client, foreign.orgId);
      for (const table of ["idempotency_keys", "sync_baselines", "sync_baseline_entries", "sync_baseline_members", "approvals", "audit_events"]) {
        expect((await client.query(`select org_id from ${table} where org_id = $1`, [tenant.orgId])).rows).toEqual([]);
      }
    });
  });

  it("rejects import without sync:write and anchor writes without either write scope", async () => {
    const exported = await exportMarkdown();
    for (const token of [reader, writer]) expect((await push(exported, token)).statusCode).toBe(403);
    expect((await setAnchors({}, 1, reader)).statusCode).toBe(403);
  });
});
