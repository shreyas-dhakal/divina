import { randomBytes } from "node:crypto";
import { parsePromisesMarkdown, type PromiseRecord } from "@divina/spec";
import { Pool } from "pg";
// Dropping the throwaway database in teardown terminates connected clients; without an
// error listener pg re-throws that as an unhandled error (flaky on CI, see PR #25).
const ignorePoolError = (): void => {};

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrap, issueToken } from "../src/bootstrap.js";
import { setTenant, transaction } from "../src/db.js";
import { migrate } from "../src/migrate.js";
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
    await owner.query(`grant usage on schema public to ${role};
      grant select on orgs, projects, api_tokens, promise_sources, promises, promise_revisions,
        promise_anchors, idempotency_keys, approvals, owner_routes to ${role};
      grant select (org_id, seq, hash), insert on audit_events to ${role};
      grant usage on sequence audit_events_seq_seq to ${role};
      grant insert on promises, promise_revisions, promise_anchors, idempotency_keys, approvals to ${role};
      grant update (current_rev) on promises to ${role};
      grant update (response) on idempotency_keys to ${role}`);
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
    for (const [target, token, record] of [
      [path, tenant.token, fixture],
      [foreignPath, foreign.token, { ...fixture, id: "foreign-only" }],
    ] as const) {
      const response = await server.inject({ method: "POST", url: `${target}/promises`, headers: auth(token), payload: record });
      expect(response.statusCode, response.body).toBe(201);
    }
    await owner.query(`with g as (insert into groups (org_id, name) values ($1, 'Legal') returning id)
      insert into owner_routes (org_id, owner, group_id) select $1, 'legal', id from g`, [tenant.orgId]);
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

  it("reports changes since the old base and distinguishes server-only changes from repo edits", async () => {
    const exported = await exportMarkdown();
    const [current] = parsePromisesMarkdown(exported.markdown).promises;
    const update = await server.inject({
      method: "PUT", url: `${path}/promises/refund`, headers: auth(tenant.token),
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

  it("requires the current anchor revision for concurrent writes and allows either write scope", async () => {
    const record = await server.inject({ url: `${path}/promises/refund`, headers: auth(reader) });
    const revision = Number(record.headers["x-divina-anchor-revision"]);
    const [first, second] = await Promise.all([
      setAnchors({ keys: ["refund_days"] }, revision),
      setAnchors({ keys: ["billing_days"] }, revision, writer),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 412]);
    const winner = first.statusCode === 200 ? first : second;
    expect(winner.headers.etag).toBe(`"${revision + 1}"`);
    expect(winner.json().revision).toBe(revision + 1);
    for (const token of [sync, writer]) {
      const repeat = await setAnchors(winner.json().anchors, revision + 1, token);
      expect(repeat.statusCode, repeat.body).toBe(200);
      expect(repeat.json()).toEqual(winner.json());
    }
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
    for (const table of ["idempotency_keys", "approvals"] as const) {
      expect((await owner.query(`select org_id from ${table} where org_id = $1`, [tenant.orgId])).rows).toHaveLength(1);
    }
    expect((await owner.query(
      "select org_id from audit_events where org_id = $1 and action = 'anchors.confirmed'", [tenant.orgId],
    )).rows).toHaveLength(1);
    await transaction(runtime, async (client) => {
      await setTenant(client, foreign.orgId);
      for (const table of ["idempotency_keys", "approvals", "audit_events"]) {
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
