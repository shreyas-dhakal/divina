import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import { humanSession } from "./human.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runApprovalMaintenance } from "../src/approvals.js";
import { bootstrap } from "../src/bootstrap.js";
import { migrate } from "../src/migrate.js";
import { buildServer } from "../src/server.js";
import { baselineChunk, prepareExport } from "../src/sync.js";
import { installRuntimeGrants } from "./runtime-grants.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for sync baseline tests in CI");
const ignorePoolError = (): void => {};
const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const noDelivery = { async send() { throw new Error("Unexpected delivery"); } };

async function database(prefix: string) {
  const name = `${prefix}_${randomBytes(6).toString("hex")}`;
  const url = new URL(databaseUrl!);
  const control = new Pool({ connectionString: url.href });
  control.on("error", ignorePoolError);
  await control.query(`create database ${name}`);
  url.pathname = "/" + name;
  const owner = new Pool({ connectionString: url.href });
  owner.on("error", ignorePoolError);
  return {
    name, url, owner,
    async drop(pool?: Pool, role?: string) {
      await pool?.end();
      await owner.end();
      await control.query(`drop database if exists ${name} with (force)`);
      if (role) await control.query(`drop role if exists ${role}`);
      await control.end();
    },
  };
}

// Synthetic projects: rows are inserted directly because the API creates one promise per request.
async function seed(owner: Pool, orgId: string, projectId: string, count: number, offset = 0): Promise<void> {
  await owner.query(`
    with made as (
      insert into promises (org_id, slug)
      select $1, 'p' || lpad(i::text, 6, '0') from generate_series($3::int, $3::int + $4::int - 1) i returning id, slug
    ), revised as (
      insert into promise_revisions (org_id, promise_id, rev, promise, source, severity, origin, content_hash, created_by)
      select $1, id, 1, 'Synthetic promise ' || slug, 'Terms ' || slug, 'review', 'api', digest(slug, 'sha256'), 'system:fixture'
      from made returning promise_id
    )
    insert into promise_anchors (org_id, promise_id, project_id, rev, anchors)
    select $1, promise_id, $2, 1, '{"files":["src/x.ts"]}' from revised`, [orgId, projectId, offset, count]);
}

describe.skipIf(!databaseUrl)("dedicated sync baseline store", () => {
  const role = "divina_baseline_" + randomBytes(6).toString("hex");
  let db: Awaited<ReturnType<typeof database>>;
  let runtime: Pool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let tenant: Awaited<ReturnType<typeof bootstrap>>;
  const base = "/v1/orgs/acme/projects/web";
  const count = async (table: string, where = "true") =>
    (await db.owner.query(`select count(*)::int as n from ${table} where ${where}`)).rows[0].n as number;
  const exportMarkdown = async (url = base, token = tenant.token) => {
    const response = await app.inject({ url: url + "/export", headers: { ...auth(token), accept: "text/markdown" } });
    expect(response.statusCode, response.body).toBe(200);
    return { markdown: response.body, baseHash: response.headers["x-divina-base-hash"] as string, etag: String(response.headers.etag) };
  };

  beforeAll(async () => {
    db = await database("divina_baselines");
    const password = randomBytes(24).toString("hex");
    await db.owner.query(`create role ${role} login password '${password}'`);
    await migrate(db.owner);
    await installRuntimeGrants(db.owner, role);
    tenant = await bootstrap(db.owner, "acme", "web", ["admin", "promises:read", "promises:write", "sync:write"]);
    const url = new URL(db.url.href);
    url.username = role;
    url.password = password;
    runtime = new Pool({ connectionString: url.href, max: 2 });
    runtime.on("error", ignorePoolError);
    // Test pruning explicitly so the background timer cannot delete the race fixture early.
    await db.owner.query(`revoke execute on function prune_server_replay_state() from ${role}`);
    app = await buildServer(runtime, { logger: false });
    await app.ready();
    await db.owner.query(`grant execute on function prune_server_replay_state() to ${role}`);
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop(runtime, role);
  });

  it("stores each distinct promise entry once across baselines and syncs from an older base", async () => {
    await seed(db.owner, tenant.orgId, tenant.projectId, 50);
    const first = await exportMarkdown();
    expect(await count("sync_baselines")).toBe(1);
    expect(await count("sync_baseline_entries")).toBe(50);
    expect(await count("sync_baseline_members")).toBe(50);
    expect(await count("idempotency_keys", "key like ' sync-base:%'")).toBe(0);

    // One promise changes on the server: the new baseline adds one entry and 50 membership keys.
    const changed = await app.inject({ method: "PUT", url: base + "/promises/p000007", headers: auth(await humanSession(db.owner, tenant.orgId)),
      payload: { id: "p000007", promise: "Edited on the server", source: "Terms p000007", severity: "review" } });
    expect(changed.statusCode, changed.body).toBe(200);
    const second = await exportMarkdown();
    expect(second.baseHash).not.toBe(first.baseHash);
    expect(await count("sync_baselines")).toBe(2);
    expect(await count("sync_baseline_entries")).toBe(51);
    expect(await count("sync_baseline_members")).toBe(100);

    // Re-exporting an unchanged project is idempotent and keeps the first capture time.
    await db.owner.query("update sync_baselines set created_at = created_at - interval '1 day'");
    const created = (await db.owner.query("select created_at from sync_baselines where base_hash = $1", [second.baseHash])).rows[0].created_at;
    const again = await exportMarkdown();
    expect(again.baseHash).toBe(second.baseHash);
    expect(await count("sync_baselines")).toBe(2);
    expect((await db.owner.query("select created_at from sync_baselines where base_hash = $1", [second.baseHash])).rows[0].created_at)
      .toEqual(created);

    // A client holding the older baseline still gets a three-way result (no unknown_base_hash).
    const stale = await app.inject({ method: "POST", url: base + "/sync/import", headers: auth(tenant.token),
      payload: { baseHash: first.baseHash, promises: [] } });
    expect(stale.statusCode, stale.body).toBe(200);
    expect(stale.json().changedOnServer).toEqual(["p000007"]);
    const unknown = await app.inject({ method: "POST", url: base + "/sync/import", headers: auth(tenant.token),
      payload: { baseHash: "0".repeat(64), promises: [] } });
    expect(unknown.statusCode).toBe(409);
    expect(unknown.json().code).toBe("unknown_base_hash");
  });

  it("falls back to a baseline written to the replay ledger by an older server", async () => {
    const { rows: [token] } = await db.owner.query("select id from api_tokens where org_id = $1 limit 1", [tenant.orgId]);
    await db.owner.query(`insert into idempotency_keys (org_id, project_id, token_id, key, request_hash, response)
      values ($1, $2, $3, $4, decode(repeat('00', 32), 'hex'), '[]')`,
    [tenant.orgId, tenant.projectId, token.id, ` sync-base:${"ab".repeat(32)}`]);
    const response = await app.inject({ method: "POST", url: base + "/sync/import", headers: auth(tenant.token),
      payload: { baseHash: "ab".repeat(32), promises: [] } });
    expect(response.statusCode, response.body).toBe(200);
  });

  it("treats a non-snapshot legacy row as an unknown base", async () => {
    const baseHash = "cd".repeat(32);
    await db.owner.query(`insert into idempotency_keys (org_id, project_id, token_id, key, request_hash, response)
      select org_id, $2, id, $3, decode(repeat('00', 32), 'hex'), '{}' from api_tokens where org_id = $1`,
    [tenant.orgId, tenant.projectId, ` sync-base:${baseHash}`]);
    const response = await app.inject({ method: "POST", url: base + "/sync/import", headers: auth(tenant.token),
      payload: { baseHash, promises: [] } });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().code).toBe("unknown_base_hash");
  });

  it("preserves the capture time when re-exporting a base still in the legacy ledger", async () => {
    const old = await bootstrap(db.owner, "legacy-capture", "web", ["promises:read"]);
    const { baseHash } = prepareExport(old.projectId, []);
    const capture = new Date("2026-01-02T03:04:05Z");
    await db.owner.query(`insert into idempotency_keys (org_id, project_id, token_id, key, request_hash, response, created_at)
      select org_id, $2, id, $3, decode(repeat('00', 32), 'hex'), '[]', $4 from api_tokens where org_id = $1`,
    [old.orgId, old.projectId, ` sync-base:${baseHash}`, capture]);
    const exported = await app.inject({ url: "/v1/orgs/legacy-capture/projects/web/export",
      headers: { ...auth(old.token), accept: "text/markdown" } });
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.headers["x-divina-base-hash"]).toBe(baseHash);
    expect((await db.owner.query("select created_at from sync_baselines where base_hash = $1", [baseHash])).rows)
      .toEqual([{ created_at: capture }]);
  });

  it("rejects a baseline whose project belongs to a different tenant", async () => {
    const foreign = await bootstrap(db.owner, "foreign", "web", ["promises:read"]);
    const client = await runtime.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.org_id', $1, true)", [foreign.orgId]);
      await expect(client.query(`insert into sync_baselines (org_id, project_id, base_hash, entry_count)
        values ($1, $2, repeat('c', 64), 0)`, [foreign.orgId, tenant.projectId])).rejects.toMatchObject({ code: "23503" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("reads the complete baseline when maintenance prunes it during lookup", async () => {
    const racing = await bootstrap(db.owner, "pruning", "web", ["admin", "promises:read", "promises:write", "sync:write"]);
    const url = "/v1/orgs/pruning/projects/web";
    await seed(db.owner, racing.orgId, racing.projectId, 2);
    const old = await exportMarkdown(url, racing.token);
    const changed = await app.inject({ method: "PUT", url: url + "/promises/p000001", headers: auth(await humanSession(db.owner, racing.orgId)),
      payload: { id: "p000001", promise: "Edited during retention test", source: "Terms p000001", severity: "review" } });
    expect(changed.statusCode, changed.body).toBe(200);
    await db.owner.query("update sync_baselines set created_at = now() - interval '91 days' where base_hash = $1", [old.baseHash]);

    // Prune after the first baseline read has taken its PostgreSQL statement snapshot.
    function pruneDuringLookup(client: PoolClient) {
      const query = client.query.bind(client);
      client.query = (async (sql: string, params?: unknown[]) => {
        const result = await query(sql, params);
        if (sql.includes("from sync_baselines")) {
          client.query = query;
          await db.owner.query("select prune_server_replay_state()");
        }
        return result;
      }) as typeof client.query;
    }
    runtime.once("acquire", pruneDuringLookup);
    const imported = await app.inject({ method: "POST", url: url + "/sync/import", headers: auth(racing.token),
      payload: { baseHash: old.baseHash, promises: [] } });
    expect(imported.statusCode, imported.body).toBe(200);
    expect(imported.json().changedOnServer).toEqual(["p000001"]);
    expect(await count("sync_baselines", `base_hash = '${old.baseHash}'`)).toBe(0);
  });

  it("prunes baselines after 90 days, keeps shared entries, and leaves replay keys on their 30-day clock", async () => {
    const org = await bootstrap(db.owner, "retention", "web", ["admin", "promises:read"]);
    const { orgId, projectId } = org;
    const entry = (n: number) => `decode('${n.toString(16).padStart(2, "0").repeat(32)}', 'hex')`;
    for (const n of [1, 2, 3]) {
      await db.owner.query(`insert into sync_baseline_entries (org_id, project_id, entry_hash, promise_id, rev, fields)
        values ($1, $2, ${entry(n)}, 'p' || $3::text, 1, '{}')`, [orgId, projectId, n]);
    }
    await db.owner.query(`insert into sync_baselines (org_id, project_id, base_hash, entry_count, created_at)
      values ($1, $2, repeat('a', 64), 2, now() - interval '91 days'),
             ($1, $2, repeat('b', 64), 2, now() - interval '89 days')`, [orgId, projectId]);
    await db.owner.query(`insert into sync_baseline_members (org_id, project_id, base_hash, entry_hash) values
      ($1, $2, repeat('a', 64), ${entry(1)}), ($1, $2, repeat('a', 64), ${entry(2)}),
      ($1, $2, repeat('b', 64), ${entry(2)}), ($1, $2, repeat('b', 64), ${entry(3)})`, [orgId, projectId]);
    const { rows: [token] } = await db.owner.query("select id from api_tokens where org_id = $1", [orgId]);
    await db.owner.query(`insert into idempotency_keys (org_id, project_id, token_id, key, request_hash, created_at)
      select $1, $2, $3, k, decode(repeat('00', 32), 'hex'), now() - age from (values
        ('replay-old', interval '31 days'), ('replay-new', interval '29 days'),
        (' sync-base:legacy-old', interval '91 days'), (' sync-base:legacy-new', interval '31 days')) x(k, age)`,
    [orgId, projectId, token.id]);
    await runApprovalMaintenance(runtime, noDelivery, true);
    const rows = async (table: string, column: string) =>
      (await db.owner.query(`select ${column} as v from ${table} where org_id = $1 `, [orgId])).rows.map(({ v }) => v as string).sort();
    expect(await rows("sync_baselines", "base_hash")).toEqual(["b".repeat(64)]);
    // Entry 1 was only in the expired baseline; entry 2 is still referenced, entry 3 too.
    expect(await rows("sync_baseline_entries", "promise_id")).toEqual(["p2", "p3"]);
    expect(await count("sync_baseline_members", `org_id = '${orgId}'`)).toBe(2);
    expect(await rows("idempotency_keys", "key")).toEqual([" sync-base:legacy-new", "replay-new"]);
  });

  it("migrates legacy ledger baselines, preserving capture time and entry identity", async () => {
    const legacy = await database("divina_baseline_legacy");
    try {
      const files = (await readdir(new URL("../migrations/", import.meta.url))).filter((name) => name.endsWith(".sql")).sort();
      const target = files.find((name) => name.startsWith("0080_"))!;
      for (const file of files.filter((name) => name < target)) {
        await legacy.owner.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
      }
      const org = await bootstrap(legacy.owner, "old", "web", ["admin"]);
      await seed(legacy.owner, org.orgId, org.projectId, 5);
      const { rows: [token] } = await legacy.owner.query("select id from api_tokens where org_id = $1", [org.orgId]);
      const records = (await legacy.owner.query("select slug from promises order by slug collate \"C\"")).rows
        .map(({ slug }) => ({ id: slug, promise: `Synthetic promise ${slug}`, source: `Terms ${slug}`, severity: "review", meta: { rev: 1 } }));
      const empty = prepareExport(org.projectId, []);
      const small = prepareExport(org.projectId, records as never);
      const larger = prepareExport(org.projectId, [...records, { id: "p999999", promise: "New", source: "Terms", severity: "review", meta: { rev: 1 } }] as never);
      const capture = "2026-01-02T03:04:05Z";
      for (const exported of [empty, small, larger]) {
        await legacy.owner.query(`insert into idempotency_keys (org_id, project_id, token_id, key, request_hash, response, created_at)
          values ($1, $2, $3, $4, decode(repeat('00', 32), 'hex'), $5, $6)`,
        [org.orgId, org.projectId, token.id, ` sync-base:${exported.baseHash}`, JSON.stringify(exported.snapshot), capture]);
      }
      // Leave normal replay responses and non-snapshot legacy rows in the ledger.
      await legacy.owner.query(`insert into idempotency_keys (org_id, project_id, token_id, key, request_hash, response)
        values ($1, $2, $3, 'client-key', decode(repeat('00', 32), 'hex'), '{}'),
          ($1, $2, $3, ' sync-base:' || repeat('d', 64), decode(repeat('00', 32), 'hex'), '{}')`,
      [org.orgId, org.projectId, token.id]);

      await legacy.owner.query(await readFile(new URL(`../migrations/${target}`, import.meta.url), "utf8"));
      const q = async (sql: string) => (await legacy.owner.query(sql)).rows;
      expect(await q("select base_hash, entry_count, created_at from sync_baselines order by entry_count")).toEqual([
        { base_hash: empty.baseHash, entry_count: 0, created_at: new Date(capture) },
        { base_hash: small.baseHash, entry_count: 5, created_at: new Date(capture) },
        { base_hash: larger.baseHash, entry_count: 6, created_at: new Date(capture) },
      ]);
      expect(await q("select count(*)::int as n from sync_baseline_entries")).toEqual([{ n: 6 }]);
      expect(await q("select count(*)::int as n from sync_baseline_members")).toEqual([{ n: 11 }]);
      expect((await q("select key from idempotency_keys")).map(({ key }) => key).sort())
        .toEqual([` sync-base:${"d".repeat(64)}`, "client-key"]);

      // The SQL digest matches the application digest used for deduplication.
      const entries = await q("select entry_hash from sync_baseline_entries");
      expect(entries).toHaveLength(6);
      const { Buffer } = await import("node:buffer");
      const { createHash } = await import("node:crypto");
      const fields = larger.snapshot[5]![1].fields;
      const expected = createHash("sha256").update(
        `p999999\n1\n${["promise", "value", "scope", "source", "severity", "enforce", "owner"].map((f) => fields[f as keyof typeof fields]).join(",")}`).digest();
      expect(entries.some(({ entry_hash }) => Buffer.compare(entry_hash, expected) === 0)).toBe(true);

    } finally {
      await legacy.drop();
    }
  }, 30_000);

  it("writes a large synthetic project in bounded chunks and reads back the complete baseline", async () => {
    const big = await bootstrap(db.owner, "large", "web", ["admin", "promises:read", "promises:write", "sync:write"]);
    const total = baselineChunk * 3 + 17;
    await seed(db.owner, big.orgId, big.projectId, total);
    const url = "/v1/orgs/large/projects/web";
    const response = await app.inject({ url: url + "/export", headers: { ...auth(big.token), accept: "text/markdown" } });
    expect(response.statusCode, response.body).toBe(200);
    const baseHash = response.headers["x-divina-base-hash"] as string;
    expect(await count("sync_baseline_members", `org_id = '${big.orgId}'`)).toBe(total);
    expect(await count("sync_baseline_entries", `org_id = '${big.orgId}'`)).toBe(total);
    // Change one promise, then sync from the stored baseline: all entries are read back from the store.
    const edited = await app.inject({ method: "PUT", url: url + "/promises/p000010", headers: auth(await humanSession(db.owner, big.orgId)),
      payload: { id: "p000010", promise: "Edited on the server", source: "Terms p000010", severity: "review" } });
    expect(edited.statusCode, edited.body).toBe(200);
    const pushed = await app.inject({ method: "POST", url: url + "/sync/import", headers: auth(big.token),
      payload: { baseHash, promises: [] } });
    expect(pushed.statusCode, pushed.body).toBe(200);
    expect(pushed.json().changedOnServer).toEqual(["p000010"]);
  }, 60_000);
});

// Same shape as the parser perf tests: a 10x larger project must stay near-linear (ratio under 30x),
// with bounded retries for scheduler noise. The small-input time is floored before taking the ratio.
describe.skipIf(!databaseUrl)("perf: sync baseline capture and lookup", () => {
  const FLOOR_MS = 5;
  const role = "divina_baseline_perf_" + randomBytes(6).toString("hex");
  let db: Awaited<ReturnType<typeof database>>;
  let runtime: Pool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  const sizes = [200, 2000] as const;
  const projects: { token: string; orgId: string }[] = [];

  beforeAll(async () => {
    db = await database("divina_baseline_perf");
    const password = randomBytes(24).toString("hex");
    await db.owner.query(`create role ${role} login password '${password}'`);
    await migrate(db.owner);
    await installRuntimeGrants(db.owner, role);
    const url = new URL(db.url.href);
    url.username = role;
    url.password = password;
    runtime = new Pool({ connectionString: url.href, max: 2 });
    runtime.on("error", ignorePoolError);
    app = await buildServer(runtime, { logger: false });
    // Audit event generation is outside the measured export. Skip it for these bulk fixtures.
    await db.owner.query(`
      alter table promises disable trigger audit_promise_admin;
      alter table promise_revisions disable trigger audit_promise_revision;
      alter table promise_anchors disable trigger audit_promise_anchors`);
    for (const size of sizes) {
      const org = await bootstrap(db.owner, `perf${size}`, "web", ["admin", "promises:read", "sync:write"]);
      await seed(db.owner, org.orgId, org.projectId, size);
      projects.push({ token: org.token, orgId: org.orgId });
    }
    await db.owner.query(`
      alter table promises enable trigger audit_promise_admin;
      alter table promise_revisions enable trigger audit_promise_revision;
      alter table promise_anchors enable trigger audit_promise_anchors`);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop(runtime, role);
  });

  async function capture(index: number): Promise<number> {
    const { token, orgId } = projects[index]!;
    await db.owner.query("delete from sync_baseline_members where org_id = $1", [orgId]);
    await db.owner.query("delete from sync_baselines where org_id = $1", [orgId]);
    const started = performance.now();
    const response = await app.inject({ url: `/v1/orgs/perf${sizes[index]}/projects/web/export`, headers: { ...auth(token), accept: "text/markdown" } });
    const elapsed = performance.now() - started;
    expect(response.statusCode).toBe(200);
    return elapsed;
  }

  it("10x more promises costs under 30x to export and capture a baseline", { retry: 3, timeout: 60_000 }, async () => {
    const small = await capture(0);
    const large = await capture(1);
    expect(large / Math.max(small, FLOOR_MS)).toBeLessThan(30);
    expect(large).toBeLessThan(5_000);
  });
});
