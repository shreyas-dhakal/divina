import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStoreConformance } from "@getdivina/remote-store/conformance";
import { RemoteStore } from "@getdivina/remote-store";
import { parsePromisesMarkdown, type PromiseRecord } from "@getdivina/spec";
import { Pool } from "pg";
import { humanSession } from "./human.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import { migrate } from "../src/migrate.js";
import { installRuntimeGrants } from "./runtime-grants.js";
import { bootstrap, issueToken } from "../src/bootstrap.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for server tests in CI");
if (!databaseUrl) console.warn("Skipping hosted server integration tests because DATABASE_URL is unset");

const ignorePoolError = (): void => {};

describe.skipIf(!databaseUrl)("hosted API with PostgreSQL", () => {
  const suffix = randomBytes(6).toString("hex");
  const database = `divina_test_${suffix}`;
  const role = `divina_app_${suffix}`;
  const probeRole = `${role}_rls`;
  const path = "/v1/orgs/acme/projects/web/promises";
  const otherPath = "/v1/orgs/other/projects/web/promises";
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const logs: string[] = [];
  let server: Awaited<ReturnType<typeof buildServer>>;
  let pool: Pool;
  let owner: Pool;
  let control: Pool;
  let url: string;
  let cacheDir: string;
  let fixtures: PromiseRecord[];
  let reader: string;
  let writer: string;
  let operator: string; // human session: operator writes (F-05)
  let otherOperator: string;
  let other: string;
  let acmeId: string;
  let otherId: string;
  let otherProjectId: string;
  let otherPromiseId: string;
  let restricted: string;
  let readWrite: string;

  beforeAll(async () => {
    const adminUrl = new URL(databaseUrl!);
    control = new Pool({ connectionString: adminUrl.href });
    // Postgres terminates connected clients when the throwaway database is dropped in
    // teardown; without a listener pg re-throws that as an unhandled error (flaky on CI).
    control.on("error", ignorePoolError);
    const password = randomBytes(32).toString("hex");
    await control.query(`create database ${database}`);
    await control.query(`create role ${role} login password '${password}'`);
    await control.query(`create role ${probeRole}`);
    adminUrl.pathname = `/${database}`;
    owner = new Pool({ connectionString: adminUrl.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await migrate(owner);
    await installRuntimeGrants(owner, role);
    const appUrl = new URL(adminUrl);
    appUrl.username = role;
    appUrl.password = password;
    pool = new Pool({ connectionString: appUrl.href, max: 2 });
    pool.on("error", ignorePoolError);
    const scopes = ["promises:read", "promises:write", "admin"] as const;
    const acme = await bootstrap(owner, "acme", "web", [...scopes]);
    const second = await bootstrap(owner, "other", "web", [...scopes]);
    const mobile = await bootstrap(owner, "mobile-owner", "web", [...scopes]);
    acmeId = acme.orgId;
    otherId = second.orgId;
    otherProjectId = second.projectId;
    writer = acme.token;
    other = second.token;
    reader = await issueToken(owner, acme.orgId, acme.projectId, ["promises:read"]);
    readWrite = await issueToken(owner, acme.orgId, acme.projectId, ["promises:read", "promises:write"]);
    restricted = mobile.token;
    operator = await humanSession(owner, acme.orgId, "admin");
    otherOperator = await humanSession(owner, second.orgId, "admin");
    await owner.query("insert into projects (org_id, slug) values ($1, 'mobile')", [mobile.orgId]);

    cacheDir = await mkdtemp(join(tmpdir(), "divina-server-"));
    server = await buildServer(pool, { logger: { level: "trace", stream: { write: (line: string) => logs.push(line) } } });
    url = await server.listen({ host: "127.0.0.1", port: 0 });
    const parsed = parsePromisesMarkdown(await readFile(new URL("../../../examples/PROMISES.md", import.meta.url), "utf8"));
    expect(parsed.errors).toEqual([]);
    fixtures = parsed.promises.sort((a, b) => (a.id < b.id ? -1 : 1));
    for (const record of fixtures) {
      const response = await server.inject({ method: "POST", url: path, headers: auth(operator), payload: record });
      expect(response.statusCode, response.body).toBe(201);
    }
    expect((await server.inject({
      method: "POST", url: otherPath, headers: auth(otherOperator), payload: { ...fixtures[0], id: "private-other" },
    })).statusCode).toBe(201);
    otherPromiseId = (await owner.query("select id from promises where org_id = $1", [otherId])).rows[0].id;
  }, 20_000);

  afterAll(async () => {
    await server?.close();
    await pool?.end();
    await owner?.end();
    if (control) {
      try {
        await control.query(`drop database if exists ${database} with (force)`);
        await control.query(`drop role if exists ${role}`);
        await control.query(`drop role if exists ${probeRole}`);
      } finally {
        await control.end();
      }
    }
    if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
  });

  runStoreConformance("RemoteStore against @getdivina/server", (mode) => new RemoteStore({
    url, org: "acme", project: "web", token: mode === "ready" ? reader : "invalid",
    cacheDir, onUnavailable: "fail",
  }));

  it("serves exactly the local records and exports round-trippable Markdown and JSON", async () => {
    const remote = new RemoteStore({ url, org: "acme", project: "web", token: reader, cacheDir });
    expect(await remote.list()).toEqual(fixtures);
    const exportPath = "/v1/orgs/acme/projects/web/export";
    const markdown = await server.inject({ url: exportPath, headers: { ...auth(reader), accept: "text/markdown" } });
    expect(markdown.statusCode).toBe(200);
    expect(markdown.headers["content-type"]).toMatch(/^text\/markdown/);
    expect(parsePromisesMarkdown(markdown.body)).toEqual({ promises: fixtures, errors: [] });
    const json = await server.inject({ url: exportPath, headers: auth(reader) });
    expect(json.json().items.map(({ meta, ...record }: PromiseRecord & { meta: unknown }) => record)).toEqual(fixtures);
  });

  it("paginates by id and revalidates collections, items and export", async () => {
    const first = await server.inject({ url: `${path}?limit=1`, headers: auth(reader) });
    const firstBody = first.json();
    expect(firstBody.items.map((record: PromiseRecord) => record.id)).toEqual([fixtures[0]!.id]);
    const etag = first.headers.etag as string;
    const second = await server.inject({ url: `${path}?limit=1&cursor=${firstBody.nextCursor}`, headers: auth(reader) });
    expect(second.json().items[0].id).toBe(fixtures[1]!.id);
    expect(second.headers.etag).toBe(etag);
    expect(etag).toMatch(/^"[^"]+"$/);
    expect(first.headers["x-divina-format"]).toBe("0");
    expect(first.headers["cache-control"]).toBe("private, max-age=0, must-revalidate");
    for (const route of [`${path}?limit=1`, `${path}/${fixtures[0]!.id}`, "/v1/orgs/acme/projects/web/export"]) {
      const fresh = await server.inject({ url: route, headers: auth(reader) });
      const cached = await server.inject({
        url: route, headers: { ...auth(reader), "if-none-match": `"unmatched", W/${fresh.headers.etag}` },
      });
      expect(cached.statusCode).toBe(304);
      expect(cached.body).toBe("");
    }
    const record = fixtures.at(-1)!;
    const updated = await server.inject({ method: "PUT", url: `${path}/${record.id}`, headers: auth(operator), payload: record });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().meta.rev).toBe(2);
    const changed = await server.inject({
      url: `${path}?limit=1`, headers: { ...auth(reader), "if-none-match": etag },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
  });

  it("authorizes reads before validating or looking up resources", async () => {
    expect((await server.inject({ url: path })).statusCode).toBe(401);
    const secret = writer.replace(/.$/, (last) => last === "a" ? "b" : "a");
    expect((await server.inject({ url: path, headers: auth(secret) })).statusCode).toBe(401);
    expect((await server.inject({ url: otherPath, headers: auth(reader) })).statusCode).toBe(403);
    expect((await server.inject({ url: "/v1/orgs/other/projects/web/export", headers: auth(reader) })).statusCode).toBe(403);
    expect((await server.inject({ url: `${path}/private-other`, headers: auth(reader) })).statusCode).toBe(404);
    expect((await server.inject({ url: `${path}/${otherPromiseId}`, headers: auth(reader) })).statusCode).toBe(404);
    expect((await server.inject({ url: `${path}/..%2F..%2Fother`, headers: auth(reader) })).statusCode).toBe(400);
    expect((await server.inject({ url: "/v1/orgs/mobile-owner/projects/mobile/promises", headers: auth(restricted) })).statusCode).toBe(403);
    expect((await server.inject({ url: "/v1/orgs/acme/projects/web/export", headers: auth(reader) })).body).not.toContain("private-other");
    expect((await server.inject({ url: otherPath, headers: auth(other) })).json().items[0].id).toBe("private-other");
  });

  it("holds the same boundary on a raw non-owner database connection", async () => {
    const client = await pool.connect();
    try {
      expect((await client.query("select id from promises")).rows).toEqual([]);
      await client.query("begin");
      await client.query("select set_config('app.org_id', $1, true)", [acmeId]);
      expect((await client.query("select id from promises where org_id = $1", [otherId])).rows).toEqual([]);
      expect((await client.query("update promises set current_rev = 1 where id = $1", [otherPromiseId])).rowCount).toBe(0);
      expect((await client.query("select id from projects where id = $1", [otherProjectId])).rows).toEqual([]);
      await expect(client.query("insert into promises (org_id, slug) values ($1, 'cross-tenant')", [otherId])).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("rollback");
      expect((await client.query("select id from promises")).rows).toEqual([]);
      client.release();
    }
  });

  it("keeps promises and anchors scoped to the requested project", async () => {
    await owner.query("insert into projects (org_id, slug) values ($1, 'second')", [acmeId]);
    const admin = operator;
    const secondPath = "/v1/orgs/acme/projects/second/promises";
    expect((await server.inject({ url: secondPath, headers: auth(admin) })).json().items).toEqual([]);
    const record = fixtures[0]!;
    const itemPath = `${secondPath}/${record.id}`;
    expect((await server.inject({ url: itemPath, headers: auth(admin) })).statusCode).toBe(404);
    expect((await server.inject({ method: "PUT", url: itemPath, headers: auth(admin), payload: record })).statusCode).toBe(404);
  });

  it("validates read filters and returns safe problem details", async () => {
    const bad = await server.inject({ url: `${path}?limit=501`, headers: auth(reader) });
    expect(bad.statusCode).toBe(400);
    expect(bad.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(bad.json()).toMatchObject({ status: 400, code: "invalid_request", detail: expect.stringContaining("limit") });
    for (const query of ["limit=1&limit=2", "cursor=%%", "severity=urgent", "updated_since=2026-02-30T00:00:00Z"]) {
      expect((await server.inject({ url: `${path}?${query}`, headers: auth(reader) })).statusCode).toBe(400);
    }
    const filtered = await server.inject({ url: `${path}?owner=legal&severity=block&updated_since=2000-01-01T00:00:00Z`, headers: auth(reader) });
    expect(filtered.json().items.map((record: PromiseRecord) => record.id)).toEqual(fixtures.filter((record) => record.owner === "legal").map((record) => record.id));
  });

  it("requires both administrative scopes and replays a matching idempotent POST", async () => {
    for (const token of [reader, readWrite]) {
      expect((await server.inject({ method: "POST", url: path, headers: auth(token), payload: fixtures[0] })).statusCode).toBe(403);
    }
    const payload: PromiseRecord = {
      id: "quoted-values",
      promise: "A string with commas and colons: yes, it exports",
      source: "Private citation",
      severity: "info",
      enforce: false,
      value: { desc: " a, b ", very_small: 1.25e-9 },
      anchors: { files: ["src/{a,b}/**"], literals: ["30 in `src/{a,b}/**`"], confirmed: false },
    };
    const headers = { ...auth(operator), "idempotency-key": "same-request" };
    const post = (body: PromiseRecord) => server.inject({ method: "POST", url: path, headers, payload: body });
    const [first, second] = await Promise.all([post(payload), post(payload)]);
    expect(first.statusCode, first.body).toBe(201);
    expect(second.statusCode, second.body).toBe(201);
    expect(second.json()).toEqual(first.json());
    expect((await post({ ...payload, owner: "changed" })).statusCode).toBe(409);
    const markdown = await server.inject({ url: "/v1/orgs/acme/projects/web/export", headers: { ...auth(reader), accept: "text/markdown" } });
    const parsed = parsePromisesMarkdown(markdown.body);
    expect(parsed.errors).toEqual([]);
    expect(parsed.promises.find(({ id }) => id === payload.id)).toEqual(payload);
    const invalid = await post({ ...payload, id: "unrepresentable", value: { numeric_string: "42" } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().detail).toContain("value");
    const oversized = await post({ ...payload, promise: "x".repeat(70_000) });
    expect(oversized.statusCode).toBe(413);
    expect(logs.join("")).not.toContain("Private citation");
    expect(logs.join("")).not.toContain(operator);
    expect(logs.join("")).not.toContain(writer);
  });

  it("omits retired promises and proposed imports", async () => {
    const record = { ...fixtures[0]!, id: "retire-me" };
    expect((await server.inject({ method: "POST", url: path, headers: auth(operator), payload: record })).statusCode).toBe(201);
    await owner.query("update promises set status = 'retired' where org_id = $1 and slug = 'retire-me'", [acmeId]);
    await owner.query(`with i as (insert into imports (org_id, extractor) values ($1, 'manual') returning id)
      insert into import_candidates (org_id, import_id, proposed)
      select $1, id, '{"id":"unconfirmed-candidate"}' from i`, [acmeId]);
    expect((await server.inject({ url: `${path}/retire-me`, headers: auth(reader) })).statusCode).toBe(404);
    expect((await server.inject({ url: `${path}/unconfirmed-candidate`, headers: auth(reader) })).statusCode).toBe(404);
    for (const route of [path, "/v1/orgs/acme/projects/web/export"]) {
      const response = await server.inject({ url: route, headers: auth(reader) });
      expect(response.body).not.toMatch(/retire-me|unconfirmed-candidate/);
    }
    expect((await server.inject({ url: "/healthz" })).statusCode).toBe(200);
    await expect(buildServer(owner)).rejects.toThrow("non-owner");
  });

  it("rejects expired and revoked credentials and rate limits each valid token", async () => {
    const expired = await issueToken(owner, acmeId, null, ["promises:read"]);
    const revoked = await issueToken(owner, acmeId, null, ["promises:read"]);
    const storage = await owner.query("select to_jsonb(t) as stored, octet_length(token_hash) as hash_length from api_tokens t where id = $1", [expired.slice(4, 40)]);
    expect(storage.rows[0].hash_length).toBe(32);
    expect(JSON.stringify(storage.rows[0].stored)).not.toContain(expired);
    await owner.query("update api_tokens set expires_at = now() where id = $1", [expired.slice(4, 40)]);
    await owner.query("update api_tokens set revoked_at = now() where id = $1", [revoked.slice(4, 40)]);
    for (const token of [expired, revoked]) {
      const response = await server.inject({ url: path, headers: auth(token) });
      expect(response.statusCode).toBe(401);
      expect(response.headers["www-authenticate"]).toBe("Bearer");
    }
    const limited = await buildServer(pool, { logger: false, requestsPerMinute: 1 });
    try {
      expect((await limited.inject({ url: path, headers: auth(reader) })).statusCode).toBe(200);
      const response = await limited.inject({ url: path, headers: auth(reader) });
      expect(response.statusCode).toBe(429);
      expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
      expect((await limited.inject({ url: otherPath, headers: auth(other) })).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it("enforces the RLS policy on each tenant table", async () => {
    const { rows: tables } = await owner.query<{ table_name: string; column_name: string }>(`
      select table_name, column_name from information_schema.columns
      where table_schema = 'public' and (column_name = 'org_id' or (table_name = 'orgs' and column_name = 'id'))
      order by table_name`);
    for (const { table_name: table, column_name: tenantColumn } of tables) {
      const qualified = `public."${table.replaceAll('"', '""')}"`;
      // Give the policy probe temporary grants without changing the API role.
      const client = await owner.connect();
      try {
        await client.query("begin");
        await client.query(`grant usage on schema public to ${probeRole}`);
        await client.query(`grant select, insert, update on ${qualified} to ${probeRole}`);
        await client.query(`set local role ${probeRole}`);
        expect(await client.query(`select from ${qualified}`)).toMatchObject({ rowCount: 0 });
        await client.query("select set_config('app.org_id', $1, true)", [acmeId]);
        expect(await client.query(`select from ${qualified} where ${tenantColumn} = $1`, [otherId])).toMatchObject({ rowCount: 0 });
        expect(await client.query(`update ${qualified} set ${tenantColumn} = ${tenantColumn} where ${tenantColumn} = $1`, [otherId])).toMatchObject({ rowCount: 0 });
        await expect(client.query(`insert into ${qualified} (${tenantColumn}) values ($1)`, [otherId]), table).rejects.toMatchObject({ code: "42501" });
      } finally {
        await client.query("rollback");
        client.release();
      }
    }
  });
});
