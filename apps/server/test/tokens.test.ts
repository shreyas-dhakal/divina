import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap, issueToken } from "../src/bootstrap.js";
import { humanSession } from "./human.js";
import { migrate } from "../src/migrate.js";
import { installRuntimeGrants } from "./runtime-grants.js";
import { buildServer } from "../src/server.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for server tests in CI");
if (!databaseUrl) console.warn("Skipping token management tests because DATABASE_URL is unset");

// Dropping the throwaway database in teardown terminates connected clients; without an
// error listener pg re-throws that as an unhandled error (flaky on CI, see PR #25).
const ignorePoolError = (): void => {};

describe.skipIf(!databaseUrl)("token management with PostgreSQL", () => {
  const suffix = randomBytes(6).toString("hex");
  const database = `divina_tok_${suffix}`;
  const role = `divina_tok_app_${suffix}`;
  const logs: string[] = [];
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  let server: Awaited<ReturnType<typeof buildServer>>;
  let pool: Pool;
  let owner: Pool;
  let control: Pool;
  let admin: string; // acme, human admin session
  let editor: string; // acme, human editor session
  let readerToken: string; // acme, promises:read API token
  let adminToken: string; // acme, org-wide API token with admin: not allowed to manage tokens (F-05)
  let other: string; // another org's human admin session
  let otherIds: string[] = [];

  beforeAll(async () => {
    const adminUrl = new URL(databaseUrl!);
    control = new Pool({ connectionString: adminUrl.href });
    control.on("error", ignorePoolError);
    const password = randomBytes(32).toString("hex");
    await control.query(`create database ${database}`);
    await control.query(`create role ${role} login password '${password}'`);
    adminUrl.pathname = `/${database}`;
    owner = new Pool({ connectionString: adminUrl.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await installRuntimeGrants(owner, role);
    const appUrl = new URL(adminUrl);
    appUrl.username = role;
    appUrl.password = password;
    pool = new Pool({ connectionString: appUrl.href, max: 2 });
    pool.on("error", ignorePoolError);
    const acme = await bootstrap(owner, "acme", "web", ["promises:read", "admin"]);
    admin = await humanSession(owner, acme.orgId, "admin");
    editor = await humanSession(owner, acme.orgId, "editor");
    readerToken = await issueToken(owner, acme.orgId, acme.projectId, ["promises:read"]);
    adminToken = acme.token;
    const second = await bootstrap(owner, "other", "web", ["promises:read", "admin"]);
    other = await humanSession(owner, second.orgId, "admin");
    otherIds = (await owner.query("select id from api_tokens where org_id = $1", [second.orgId])).rows.map((r) => r.id);
    await owner.query("insert into projects (org_id, slug) values ($1, 'mobile')", [acme.orgId]);
    server = await buildServer(pool, { logger: { level: "trace", stream: { write: (line: string) => logs.push(line) } } });
  });

  afterAll(async () => {
    await server?.close();
    await pool?.end();
    await owner?.end();
    await control?.query(`drop database if exists ${database} with (force)`);
    await control?.query(`drop role if exists ${role}`);
    await control?.end();
  });

  const call = (method: "GET" | "POST" | "DELETE", url: string, token: string, payload?: object, headers = {}) =>
    server.inject({ method, url, headers: { ...auth(token), ...headers }, payload });
  const create = (token: string, body: object, headers = {}) => call("POST", "/v1/orgs/acme/tokens", token, body, headers);

  it("needs an administrator's human session: tokens and other roles are refused (F-05)", async () => {
    const body = { name: "x", kind: "ci", scopes: ["promises:read"] };
    for (const token of [readerToken, adminToken]) {
      for (const response of [
        await call("GET", "/v1/orgs/acme/tokens", token),
        await call("POST", "/v1/orgs/acme/tokens", token, body),
        await call("DELETE", "/v1/orgs/acme/tokens/3b8f6f2e-0000-4000-8000-000000000000", token),
      ]) {
        expect(response.statusCode).toBe(403);
        expect(response.json().code).toBe("human_required");
      }
    }
    expect((await call("GET", "/v1/orgs/acme/tokens", editor)).json().code).toBe("admin_required");
    expect((await call("POST", "/v1/orgs/acme/tokens", editor, body)).statusCode).toBe(403);
    expect((await server.inject({ method: "GET", url: "/v1/orgs/acme/tokens" })).statusCode).toBe(401);
    expect((await owner.query("select count(*)::int as n from api_tokens where name = 'x'")).rows[0].n).toBe(0);
  });

  it("creates a token, shows the secret once, and stores only a hash", async () => {
    const res = await create(admin, { name: "ci-web", kind: "ci", scopes: ["promises:read"], project: "web", expiresInDays: 7 });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { token, item } = res.json();
    expect(token).toMatch(/^dvn_[0-9a-f-]{36}\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    expect(item).toMatchObject({ name: "ci-web", kind: "ci", scopes: ["promises:read"], projects: ["web"], status: "active", lastUsedAt: null });
    expect(item.prefix).toBe(token.slice(0, 12));
    expect(Date.parse(item.expiresAt) - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    // The new secret works against the API.
    expect((await call("GET", "/v1/orgs/acme/projects/web/promises", token)).statusCode).toBe(200);
    // The database never holds the secret. A person, not a token, created it, and the audit log says who.
    const stored = await owner.query("select token_hash, created_by_token, last_used_at from api_tokens where id = $1", [item.id]);
    expect(stored.rows[0].token_hash.length).toBe(32);
    expect(stored.rows[0].created_by_token).toBeNull();
    expect(stored.rows[0].last_used_at).toBeInstanceOf(Date);
    const audit = await owner.query("select actor_kind, actor_id from audit_events where action = 'token.issued' and subject_id = $1", [item.id]);
    expect(audit.rows[0].actor_kind).toBe("user");
    const lastUsedAt = stored.rows[0].last_used_at.toISOString();
    expect(Date.parse(lastUsedAt)).toBeGreaterThanOrEqual(Date.parse(item.createdAt));
    // It is not returned again by any read.
    const list = await call("GET", "/v1/orgs/acme/tokens", admin);
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(token);
    expect(list.body).not.toContain(token.split(".")[2]);
    expect(list.body).not.toMatch(/token_hash|tokenHash|"token"/);
    expect(list.json().items.find((t: { id: string }) => t.id === item.id)).toEqual({ ...item, lastUsedAt });
    expect(logs.join("")).not.toContain(token.split(".")[2]);
    expect(logs.join("")).not.toContain(admin);
  });

  it("validates input", async () => {
    for (const body of [
      {}, { name: "", kind: "ci", scopes: ["promises:read"] }, { name: "a", kind: "nope", scopes: ["promises:read"] },
      { name: "a", kind: "ci", scopes: [] }, { name: "a", kind: "ci", scopes: ["root"] },
      { name: "a", kind: "ci", scopes: ["promises:read"], expiresInDays: 0 },
      { name: "a", kind: "ci", scopes: ["promises:read"], expiresInDays: 366 },
      { name: "a", kind: "ci", scopes: ["promises:read"], extra: 1 },
      { name: "a", kind: "ci", scopes: ["promises:read"], project: "Bad Slug" },
    ]) {
      const res = await create(admin, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.headers["content-type"]).toContain("application/problem+json");
    }
    expect((await create(admin, { name: "a", kind: "ci", scopes: ["promises:read"], project: "missing" })).statusCode).toBe(404);
  });

  it("lets an administrator session mint org-wide and project tokens", async () => {
    expect((await create(admin, { name: "m", kind: "agent", scopes: ["promises:read", "sync:write"], project: "mobile" })).statusCode).toBe(201);
    expect((await create(admin, { name: "wide", kind: "service", scopes: ["promises:read"] })).statusCode).toBe(201);
    const list = (await call("GET", "/v1/orgs/acme/tokens", admin)).json().items as { name: string; projects: string[] | null }[];
    expect(list.find((t) => t.name === "wide")?.projects).toBeNull();
    expect(list.some((t) => t.name === "m")).toBe(true);
  });

  it("is idempotent per key without replaying the secret", async () => {
    const body = { name: "idem", kind: "ci", scopes: ["promises:read"], project: "web" };
    const first = await create(admin, body, { "idempotency-key": "k1" });
    expect(first.statusCode).toBe(201);
    const replay = await create(admin, body, { "idempotency-key": "k1" });
    expect(replay.statusCode).toBe(409);
    expect(replay.json().code).toBe("already_created");
    expect(replay.body).not.toContain("dvn_");
    expect((await create(admin, { ...body, name: "different" }, { "idempotency-key": "k1" })).statusCode).toBe(422);
    expect((await create(admin, body, { "idempotency-key": "bad key" })).statusCode).toBe(400);
    const named = (await call("GET", "/v1/orgs/acme/tokens", admin)).json().items.filter((t: { name: string }) => t.name === "idem");
    expect(named).toHaveLength(1);
  });

  it("revokes a token, idempotently, and the token stops working", async () => {
    const { token, item } = (await create(admin, { name: "temp", kind: "agent", scopes: ["promises:read"], project: "web" })).json();
    expect((await call("GET", "/v1/orgs/acme/projects/web/promises", token)).statusCode).toBe(200);
    const res = await call("DELETE", `/v1/orgs/acme/tokens/${item.id}`, admin);
    expect(res.statusCode).toBe(200);
    expect(res.json().item).toMatchObject({ id: item.id, status: "revoked" });
    expect(res.body).not.toContain(token);
    const again = await call("DELETE", `/v1/orgs/acme/tokens/${item.id}`, admin);
    expect(again.statusCode).toBe(200);
    expect(again.json().item.revokedAt).toBe(res.json().item.revokedAt);
    expect((await call("GET", "/v1/orgs/acme/projects/web/promises", token)).statusCode).toBe(401);
    const audit = await owner.query("select actor_kind from audit_events where action = 'token.revoked' and subject_id = $1", [item.id]);
    expect(audit.rows[0].actor_kind).toBe("user");
  });

  it("refuses unknown or malformed ids", async () => {
    expect((await call("DELETE", "/v1/orgs/acme/tokens/3b8f6f2e-0000-4000-8000-000000000000", admin)).statusCode).toBe(404);
    expect((await call("DELETE", "/v1/orgs/acme/tokens/not-a-uuid", admin)).statusCode).toBe(400);
  });

  it("isolates tenants", async () => {
    // The caller cannot use another org's slug, and cannot see or revoke another org's tokens.
    expect((await call("GET", "/v1/orgs/other/tokens", admin)).statusCode).toBe(403);
    expect((await call("POST", "/v1/orgs/other/tokens", admin, { name: "x", kind: "ci", scopes: ["promises:read"] })).statusCode).toBe(403);
    const mine = (await call("GET", "/v1/orgs/other/tokens", other)).json().items as { id: string; name: string }[];
    expect(mine.map((t) => t.id).sort()).toEqual(otherIds.sort());
    for (const id of otherIds) {
      expect((await call("DELETE", `/v1/orgs/acme/tokens/${id}`, admin)).statusCode).toBe(404);
    }
    expect((await owner.query("select count(*)::int as n from api_tokens where org_id = (select id from orgs where slug = 'other') and revoked_at is not null")).rows[0].n).toBe(0);
    // Tokens created in acme never show in other's list, and the new tables are RLS-protected.
    await create(admin, { name: "acme-only", kind: "ci", scopes: ["promises:read"], project: "web" }, { "idempotency-key": "iso" });
    expect(JSON.stringify((await call("GET", "/v1/orgs/other/tokens", other)).json())).not.toContain("acme-only");
    // With no org set, a connection sees nothing in either new or extended table.
    const client = await pool.connect();
    try {
      expect((await client.query("select count(*)::int as n from token_idempotency")).rows[0].n).toBe(0);
      expect((await client.query("select count(*)::int as n from api_tokens")).rows[0].n).toBe(0);
    } finally {
      client.release();
    }
    const orgB = (await owner.query("select id from orgs where slug = 'other'")).rows[0].id;
    const tx = await pool.connect();
    try {
      await tx.query("begin");
      await tx.query("select set_config('app.org_id', $1, true)", [orgB]);
      expect((await tx.query("select count(*)::int as n from token_idempotency")).rows[0].n).toBe(0);
      await expect(tx.query(
        "insert into token_idempotency (org_id, token_id, key, request_hash, created_token_id) select (select id from orgs where slug='acme'), id, 'x', '\\x00', id from api_tokens limit 1",
      )).rejects.toThrow();
    } finally {
      await tx.query("rollback");
      tx.release();
    }
  });
});
