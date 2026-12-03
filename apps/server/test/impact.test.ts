import { randomBytes } from "node:crypto";
import type { InjectOptions } from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap, issueToken } from "../src/bootstrap.js";
import { migrate } from "../src/migrate.js";
import { buildServer } from "../src/server.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for server tests in CI");

const ignorePoolError = (): void => {};

describe.skipIf(!databaseUrl)("findings and account impact with PostgreSQL", () => {
  const suffix = randomBytes(6).toString("hex");
  const database = `divina_m3_${suffix}`;
  const role = `divina_m3_app_${suffix}`;
  const root = "/v1/orgs/acme";
  const project = `${root}/projects/web`;
  const otherRoot = "/v1/orgs/other";
  const otherProject = `${otherRoot}/projects/web`;
  const csv = [
    "id,display_name,plan,region,term.refund_window_days",
    'customer-ref-alpha,"Secret, Alpha",annual,au,30',
    "customer-ref-beta,Secret Beta,annual,eu,45",
    "customer-ref-gamma,,monthly,au,60",
    "customer-ref-delta,Secret Delta,annual,au,",
  ].join("\r\n");
  const forbidden = ["display_name", "external_ref", "customer-ref-", "foreign-ref-", "Secret, Alpha", "Secret Beta", "Secret Delta"];
  let control: Pool;
  let owner: Pool;
  let pool: Pool;
  let server: Awaited<ReturnType<typeof buildServer>>;
  let admin: string;
  let machine: string;
  let orgMachine: string;
  let writerOnly: string;
  let readerOnly: string;
  let otherAdmin: string;
  let otherMachine: string;
  let otherOrgMachine: string;
  let acmeId: string;
  let otherId: string;
  let projectId: string;
  let foreignProjectId: string;

  async function request(token: string, options: InjectOptions | string) {
    if (typeof options === "string") options = { url: options };
    const response = await server.inject({
      ...options,
      headers: { authorization: `Bearer ${token}`, ...options.headers },
    });
    const serialized = JSON.stringify(response.headers) + response.body;
    for (const secret of forbidden) expect(serialized).not.toContain(secret);
    return response;
  }

  function importCsv(token: string, url: string, payload: string | Buffer, key?: string) {
    return request(token, {
      method: "POST", url, payload,
      headers: { "content-type": "text/csv", ...(key && { "idempotency-key": key }) },
    });
  }

  const findings = {
    repo: "acme/web", prRef: "acme/web#12", headSha: "a".repeat(40), via: "action",
    severity: "review", verdict: "<b>Review the annual terms</b>",
    matches: [{
      promiseId: "annual", reasons: [{ kind: "file", path: "src/refunds.ts", anchor: "**/refunds.ts", excerpt: "[redacted]" }],
    }],
  };

  beforeAll(async () => {
    const adminUrl = new URL(databaseUrl!);
    control = new Pool({ connectionString: adminUrl.href });
    // Postgres may terminate idle clients when the test database is dropped.
    control.on("error", ignorePoolError);
    const password = randomBytes(32).toString("hex");
    await control.query(`create database ${database}`);
    await control.query(`create role ${role} login password '${password}'`);
    adminUrl.pathname = `/${database}`;
    owner = new Pool({ connectionString: adminUrl.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await owner.query(`grant usage on schema public to ${role};
      grant select on orgs, projects, api_tokens, promises, promise_revisions, promise_anchors, promise_account_scope,
        accounts, findings, finding_matches, check_idempotency_keys to ${role};
      grant select (org_id, id, finding_id, status, requested_at) on approvals to ${role};
      grant insert on accounts, findings, finding_matches, check_idempotency_keys to ${role};
      grant select, insert on impact_preview_budget to ${role};
      grant update (used) on impact_preview_budget to ${role};
      grant update (display_name, attributes, synced_at) on accounts to ${role};
      grant update (response) on check_idempotency_keys to ${role}`);
    adminUrl.username = role;
    adminUrl.password = password;
    pool = new Pool({ connectionString: adminUrl.href });
    pool.on("error", ignorePoolError);
    const scopes = ["findings:write", "findings:read", "impact:read"] as const;
    const acme = await bootstrap(owner, "acme", "web", [...scopes]);
    const other = await bootstrap(owner, "other", "web", [...scopes]);
    ({ orgId: acmeId, projectId, token: machine } = acme);
    ({ orgId: otherId, projectId: foreignProjectId, token: otherMachine } = other);
    admin = await issueToken(owner, acmeId, null, ["admin"]);
    otherAdmin = await issueToken(owner, otherId, null, ["admin"]);
    orgMachine = await issueToken(owner, acmeId, null, [...scopes]);
    otherOrgMachine = await issueToken(owner, otherId, null, ["impact:read"]);
    writerOnly = await issueToken(owner, acmeId, projectId, ["findings:write"]);
    readerOnly = await issueToken(owner, acmeId, projectId, ["findings:read"]);
    await owner.query("insert into projects (org_id, slug) values ($1, 'public-web')", [acmeId]);
    await owner.query("update projects set impact_exposure = 'counts' where id = $1", [projectId]);
    await owner.query("update projects set impact_count_floor = 0 where id = any($1::uuid[])", [[projectId, foreignProjectId]]);
    for (const [orgId, id] of [[acmeId, projectId], [otherId, foreignProjectId]]) {
      for (const [slug, scope, value] of [
        ["annual", { plan: "annual" }, { refund_window_days: 30 }],
        ["all", null, { refund_window_days: 30 }],
        ["unmapped", { tier: "enterprise", market: "au" }, null],
        ["annual-au", { plan: "annual", region: "au" }, null],
        ["no-match", { plan: "no-match" }, null],
        ["overrides", { plan: "annual" }, { refund_window_days: 30 }],
      ] as const) {
        await owner.query(`
          with p as (insert into promises (org_id, slug) values ($1, $2) returning id),
          r as (insert into promise_revisions (org_id, promise_id, rev, promise, value, scope, source,
            severity, origin, content_hash, created_by)
            select $1, id, 1, 'Refund policy', $3, $4, 'Terms', 'review', 'api', '\\x00', 'test' from p)
          insert into promise_anchors (org_id, promise_id, project_id, rev, anchors, confirmed)
            select $1, id, $5, 1, '{}', false from p`, [orgId, slug, value, scope, id]);
      }
    }
    server = await buildServer(pool, { logger: false });
    expect((await importCsv(admin, `${root}/accounts/import`, csv, "fixture")).statusCode).toBe(200);
    expect((await importCsv(otherAdmin, `${otherRoot}/accounts/import`, "id,plan\nforeign-ref-only,monthly", "fixture")).statusCode).toBe(200);
    const { rows } = await owner.query<{ id: string }>("select id from accounts");
    forbidden.push(...rows.map(({ id }) => id));
    const foreign = await request(otherMachine, { method: "POST", url: `${otherProject}/findings`, payload: {
      ...findings, repo: "other/web", prRef: "other/web#12",
    }, headers: { "idempotency-key": "report" } });
    expect(foreign.statusCode, foreign.body).toBe(201);
  }, 20_000);

  afterAll(async () => {
    await server?.close();
    await pool?.end();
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

  it("imports accounts atomically, checks scope and handles idempotent replays", async () => {
    const url = `${root}/accounts/import`;
    expect((await importCsv(machine, url, csv)).statusCode).toBe(403);
    const projectAdmin = await issueToken(owner, acmeId, projectId, ["admin"]);
    expect((await importCsv(projectAdmin, url, csv)).statusCode).toBe(403);
    expect((await importCsv(admin, `${otherRoot}/accounts/import`, csv)).statusCode).toBe(403);
    const keyed = () => importCsv(admin, url, csv, "initial");
    for (const result of await Promise.all([keyed(), keyed()])) {
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toEqual({ imported: 4 });
    }
    expect((await importCsv(admin, url, csv.replace("annual", "monthly"), "initial")).statusCode).toBe(409);
    expect((await importCsv(otherAdmin, `${otherRoot}/accounts/import`, "id,plan\nforeign-ref-only,monthly", "initial")).statusCode).toBe(200);
    for (const bad of [
      'id,plan\nwould-be-valid,annual\n"unclosed,annual',
      'id,plan\n"bad"characters,annual',
      "id,plan\na,annual\na,monthly",
      "id,plan,plan\na,annual,annual",
      "id,plan\na",
      "id,plan\na,",
      "id,plan,term.limit\na,annual,NaN",
      Buffer.from([0xff]),
    ]) {
      expect((await importCsv(admin, url, bad)).statusCode).toBe(400);
    }
    expect((await importCsv(admin, url, "a".repeat(65_537))).statusCode).toBe(413);
    const rows = await owner.query<{ display_name: string | null }>(
      "select display_name from accounts where org_id = $1 order by external_ref", [acmeId]);
    expect(rows.rows.map((row) => row.display_name)).toEqual(["Secret, Alpha", "Secret Beta", "Secret Delta", null]);
  });

  it("returns the golden counts and never includes account identities", async () => {
    const query = "?promises=annual,all,unmapped,annual-au,no-match";
    const response = await request(machine, `${project}/impact${query}`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ mode: "counts", promises: [
      { id: "annual", accounts: { inScope: 3 }, conflicting: { count: 1 }, warnings: [] },
      { id: "all", accounts: { inScope: 4 }, conflicting: { count: 2 }, warnings: [] },
      { id: "unmapped", accounts: { inScope: 0 }, conflicting: { count: 0 },
        warnings: ["scope key market has no matching account attribute", "scope key tier has no matching account attribute"] },
      { id: "annual-au", accounts: { inScope: 2 }, conflicting: { count: 0 }, warnings: [] },
      { id: "no-match", accounts: { inScope: 0 }, conflicting: { count: 0 }, warnings: [] },
    ] });
    expect((await request(orgMachine, `${root}/impact${query}`)).json()).toEqual(response.json());
    expect((await request(orgMachine, { method: "POST", url: `${root}/impact`,
      payload: { promiseIds: ["annual"], proposed: { annual: { refund_window_days: 14 } } },
    })).json().promises[0].conflicting).toEqual({ count: 2 });
    expect((await request(orgMachine, `${root}/projects/public-web/impact?promises=annual`)).json())
      .toEqual({ mode: "link-only", url: "/v1/orgs/acme/impact?promises=annual" });
    expect((await request(machine, `${root}/impact${query}`)).statusCode).toBe(403);
    expect((await request(machine, `${otherProject}/impact${query}`)).statusCode).toBe(403);
    expect((await request(orgMachine, `${otherRoot}/impact${query}`)).statusCode).toBe(403);
    expect((await request(orgMachine, { method: "POST", url: `${otherRoot}/impact`, payload: { promiseIds: ["annual"] } })).statusCode).toBe(403);
    expect((await request(otherMachine, `${otherProject}/impact?promises=annual`)).json().mode).toBe("link-only");
    expect((await request(otherOrgMachine, `${otherRoot}/impact?promises=annual,all`)).json().promises).toEqual([
      { id: "annual", accounts: { inScope: 0 }, conflicting: { count: 0 }, warnings: [] },
      { id: "all", accounts: { inScope: 1 }, conflicting: { count: 0 }, warnings: [] },
    ]);
    expect((await request(machine, `${project}/impact?promises=annual,unknown`)).statusCode).toBe(404);
    expect((await request(machine, `${project}/impact?promises=annual&promises=all`)).statusCode).toBe(400);
  });

  it("applies explicit account overrides to the matching promise only", async () => {
    await owner.query(`
      insert into promise_account_scope (org_id, promise_id, account_id, kind, value)
      select $1, p.id, a.id, entry.kind, entry.value
      from (values
        ('customer-ref-beta', 'exclusion', null::jsonb),
        ('customer-ref-gamma', 'commitment', null::jsonb),
        ('customer-ref-alpha', 'contract_term', '{"refund_window_days":50}'::jsonb)
      ) as entry(ref, kind, value)
      join promises p on p.org_id = $1 and p.slug = 'overrides'
      join accounts a on a.org_id = p.org_id and a.external_ref = entry.ref`, [acmeId]);
    const response = await request(machine, `${project}/impact?promises=overrides,annual`);
    expect(response.json().promises).toEqual([
      { id: "overrides", accounts: { inScope: 3 }, conflicting: { count: 2 }, warnings: [] },
      { id: "annual", accounts: { inScope: 3 }, conflicting: { count: 1 }, warnings: [] },
    ]);
  });

  it("retains verdicts as JSON data with matched revisions and supports filtered pages", async () => {
    const url = `${project}/findings`;
    const post = (payload: object) => request(machine, { method: "POST", url, payload, headers: { "idempotency-key": "report" } });
    const [created, retry] = await Promise.all([post(findings), post(findings)]);
    expect(created.statusCode, created.body).toBe(201);
    expect(retry.json()).toEqual(created.json());
    expect(created.headers["content-type"]).toMatch(/^application\/json/);
    expect(created.json()).toMatchObject({ ...findings, matches: [{ ...findings.matches[0], promiseRev: 1 }],
      impact: { mode: "counts", promises: [{ id: "annual", accounts: { inScope: 3 }, conflicting: { count: 1 } }] },
      approvalState: [] });
    expect((await post({ ...findings, verdict: "Changed" })).statusCode).toBe(409);
    const second = await request(machine, { method: "POST", url, payload: { ...findings, prRef: undefined, ref: "refs/heads/main" } });
    expect(second.statusCode, second.body).toBe(201);
    const query = `${url}?limit=1&repo=acme%2Fweb&severity=review&promise=annual`;
    const first = (await request(machine, query)).json();
    expect(first.items[0].id).toBe(second.json().id);
    const next = (await request(machine, `${query}&cursor=${first.nextCursor}`)).json();
    expect(next.items[0].id).toBe(created.json().id);
    expect(next.nextCursor).toBeNull();
    expect((await request(machine, created.headers.location as string)).json()).toEqual(created.json());
    expect((await request(readerOnly, created.headers.location as string)).json()).not.toHaveProperty("impact");
    const limited = await request(writerOnly, { method: "POST", url, payload: findings });
    expect(limited.statusCode).toBe(201);
    expect(limited.json()).not.toHaveProperty("impact");
    expect((await request(writerOnly, url)).statusCode).toBe(403);
    expect((await request(orgMachine, `${root}/projects/public-web/findings/${created.json().id}`)).statusCode).toBe(404);
    expect((await request(orgMachine, { method: "POST", url: `${root}/projects/public-web/findings`, payload: findings })).statusCode).toBe(404);

    await owner.query("update projects set impact_exposure = 'link-only' where id = $1", [projectId]);
    try {
      const suppressed = await request(machine, created.headers.location as string);
      expect(suppressed.json().impact).toEqual({ mode: "link-only", url: "/v1/orgs/acme/impact?promises=annual" });
      expect((await post(findings)).json().impact).toEqual(suppressed.json().impact);
    } finally {
      await owner.query("update projects set impact_exposure = 'counts' where id = $1", [projectId]);
    }
  });

  it("rejects source payloads, unsafe excerpts, and oversized text", async () => {
    const url = `${project}/findings`;
    for (const bad of [
      { ...findings, diff: "" },
      { ...findings, files: [] },
      { ...findings, verdict: "x".repeat(2049) },
      { ...findings, matches: [{ promiseId: "annual", reasons: [{ patch: "hidden" }] }] },
      { ...findings, matches: [{ promiseId: "annual", reasons: [{ ...findings.matches[0]!.reasons[0], excerpt: "one\ntwo" }] }] },
      { ...findings, matches: [{ promiseId: "annual", reasons: [{ ...findings.matches[0]!.reasons[0], excerpt: "x".repeat(121) }] }] },
    ]) {
      expect((await request(machine, { method: "POST", url, payload: bad })).statusCode).toBe(400);
    }
    expect((await request(machine, { method: "POST", url, payload: { ...findings, verdict: "x".repeat(65_536) } })).statusCode).toBe(413);
  });

  it("isolates findings, matches, and the import across tenants at the API boundary", async () => {
    const created = await request(otherMachine, { method: "POST", url: `${otherProject}/findings`, payload: {
      ...findings, repo: "other/web", prRef: "other/web#12",
    }, headers: { "idempotency-key": "report" } });
    expect(created.statusCode, created.body).toBe(201);
    const foreignFindingId = created.json().id;
    expect(created.json().impact.mode).toBe("link-only");
    expect((await request(machine, `${project}/findings/${foreignFindingId}`)).statusCode).toBe(404);
    expect((await request(machine, `${otherProject}/findings/${foreignFindingId}`)).statusCode).toBe(403);
    expect((await request(machine, `${otherProject}/findings`)).statusCode).toBe(403);
    expect((await request(machine, `${project}/findings?repo=other%2Fweb`)).json().items).toEqual([]);
    expect((await request(machine, { method: "POST", url: `${otherProject}/findings`, payload: findings })).statusCode).toBe(403);
    expect((await request(otherMachine, `${otherProject}/findings/${foreignFindingId}`)).statusCode).toBe(200);
  });

  it.each(["accounts", "findings", "finding_matches", "check_idempotency_keys"])(
    "enforces read, update and insert RLS on %s", async (table) => {
      expect((await owner.query(`select 1 from ${table} where org_id = $1`, [otherId])).rowCount).toBeGreaterThan(0);
      await owner.query(`grant update on ${table} to ${role}`);
      const client = await pool.connect();
      try {
        expect((await client.query(`select 1 from ${table}`)).rowCount).toBe(0);
        await client.query("begin");
        await client.query("select set_config('app.org_id', $1, true)", [acmeId]);
        expect((await client.query(`select 1 from ${table} where org_id = $1`, [otherId])).rowCount).toBe(0);
        expect((await client.query(`update ${table} set org_id = org_id where org_id = $1`, [otherId])).rowCount).toBe(0);
        await expect(client.query(`insert into ${table} (org_id) values ($1)`, [otherId])).rejects.toMatchObject({ code: "42501" });
      } finally {
        await client.query("rollback");
        client.release();
      }
    },
  );
});
