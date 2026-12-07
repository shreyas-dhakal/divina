import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap, issueToken } from "../src/bootstrap.js";
import { openCredentials, sealCredentials } from "../src/connectors/credentials.js";
import { getConnector, listConnectorTypes } from "../src/connectors/registry.js";
import { migrate } from "../src/migrate.js";
import { buildServer } from "../src/server.js";
import { installRuntimeGrants } from "./runtime-grants.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for server tests in CI");
if (!databaseUrl) console.warn("Skipping connector registry tests because DATABASE_URL is unset");

const ignorePoolError = (): void => {};
const SECRET = `sk_live_${randomBytes(12).toString("hex")}`;
const EXTRA_SECRET = `extra_${randomBytes(12).toString("hex")}`;
const ROTATED = `sk_live_${randomBytes(12).toString("hex")}`;

describe("connector registry", () => {
  it("lists all ten connectors with their kinds", () => {
    expect(listConnectorTypes()).toEqual([
      { id: "confluence", kind: "documents", displayName: expect.any(String) },
      { id: "freshdesk", kind: "tickets", displayName: expect.any(String) },
      { id: "google-drive", kind: "documents", displayName: expect.any(String) },
      { id: "hubspot", kind: "accounts", displayName: expect.any(String) },
      { id: "intercom", kind: "tickets", displayName: expect.any(String) },
      { id: "notion", kind: "documents", displayName: expect.any(String) },
      { id: "salesforce", kind: "accounts", displayName: expect.any(String) },
      { id: "sharepoint", kind: "documents", displayName: expect.any(String) },
      { id: "stripe", kind: "accounts", displayName: expect.any(String) },
      { id: "zendesk", kind: "tickets", displayName: expect.any(String) },
    ]);
    expect(getConnector("stripe")?.id).toBe("stripe");
    expect(getConnector("nope")).toBeUndefined();
  });

  it("seals credentials bound to org, project and connector", () => {
    const key = randomBytes(32);
    const sealed = sealCredentials(key, "o", "p", "c", { token: SECRET, extra: { a: "b" } });
    expect(sealed.includes(Buffer.from(SECRET))).toBe(false);
    expect(openCredentials(key, "o", "p", "c", sealed)).toEqual({ token: SECRET, extra: { a: "b" } });
    expect(openCredentials(key, "o", "p", "other", sealed)).toBeUndefined();
    expect(openCredentials(key, "o2", "p", "c", sealed)).toBeUndefined();
    expect(openCredentials(randomBytes(32), "o", "p", "c", sealed)).toBeUndefined();
  });
});

describe.skipIf(!databaseUrl)("connector admin API with PostgreSQL", () => {
  const suffix = randomBytes(6).toString("hex");
  const database = `divina_conn_${suffix}`;
  const role = `divina_conn_app_${suffix}`;
  const logs: string[] = [];
  const captured: string[] = [];
  const key = randomBytes(32);
  let upstream: (url: string, init?: RequestInit) => Response = () => new Response("{}", { status: 500 });
  const seen: Array<{ url: string; auth: string | null }> = [];
  let server: Awaited<ReturnType<typeof buildServer>>;
  let keyless: Awaited<ReturnType<typeof buildServer>>;
  let pool: Pool;
  let owner: Pool;
  let control: Pool;
  let admin: string; // acme, admin on project web
  let reader: string; // acme, promises:read only
  let orgWide: string; // acme, admin on every project
  let other: string; // another org's admin
  let acmeId = "";
  let otherId = "";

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
    pool = new Pool({ connectionString: appUrl.href, max: 4 });
    pool.on("error", ignorePoolError);
    const acme = await bootstrap(owner, "acme", "web", ["promises:read", "admin"]);
    acmeId = acme.orgId;
    admin = acme.token;
    reader = await issueToken(owner, acme.orgId, acme.projectId, ["promises:read"]);
    orgWide = await issueToken(owner, acme.orgId, null, ["promises:read", "admin"]);
    const second = await bootstrap(owner, "other", "web", ["promises:read", "admin"]);
    otherId = second.orgId;
    other = second.token;
    await owner.query("insert into projects (org_id, slug) values ($1, 'mobile')", [acme.orgId]);
    const logger = { level: "trace", stream: { write: (line: string) => logs.push(line) } };
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return upstream(url, init);
    };
    server = await buildServer(pool, { logger, connectors: { fetch, encryptionKey: key } });
    keyless = await buildServer(pool, { logger, connectors: { encryptionKey: null } });
  });

  afterAll(async () => {
    await server?.close();
    await keyless?.close();
    await pool?.end();
    await owner?.end();
    await control?.query(`drop database if exists ${database} with (force)`);
    await control?.query(`drop role if exists ${role}`);
    await control?.end();
  });

  const base = (org = "acme", project = "web") => `/v1/orgs/${org}/projects/${project}/connectors`;
  async function call(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, token: string, payload?: object,
    headers: Record<string, string> = {}, app = server) {
    const response = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload });
    // Only what the server sent back: requests legitimately contain the secret.
    captured.push(`${method} ${url} -> ${response.statusCode} ${response.body} ${JSON.stringify(response.headers)}`);
    return response;
  }
  const body = (name: string, extra: object = {}) => ({
    type: "stripe", name, config: { opaque: true }, credentials: { token: SECRET, extra: { account: EXTRA_SECRET } }, ...extra,
  });
  const created = async (name: string) => (await call("POST", base(), admin, body(name))).json().id as string;
  const audit = async (action: string, subject?: string) => (await owner.query(
    "select actor_kind, actor_id, data from audit_events where org_id = $1 and action = $2 and ($3::text is null or subject_id = $3) order by seq",
    [acmeId, action, subject ?? null])).rows;

  it("lists connector types", async () => {
    const response = await call("GET", `${base()}/connector-types`, admin);
    expect(response.statusCode).toBe(200);
    expect(response.json().items).toHaveLength(10);
    expect(response.json().items[0]).toEqual({ id: "confluence", kind: "documents", displayName: expect.any(String) });
  });

  it("creates, lists, fetches, patches and deletes a connector", async () => {
    const response = await call("POST", base(), admin, body("billing"));
    expect(response.statusCode).toBe(201);
    const item = response.json();
    expect(item).toMatchObject({
      type: "stripe", kind: "accounts", name: "billing", config: { opaque: true }, enabled: true,
      lastSyncAt: null, lastStatus: null, lastErrorCode: null,
    });
    expect(response.headers.location).toBe(`${base()}/${item.id}`);
    expect(Object.keys(item).sort()).toEqual(
      ["config", "createdAt", "enabled", "id", "kind", "lastErrorCode", "lastStatus", "lastSyncAt", "name", "type"]);

    expect((await call("GET", base(), admin)).json().items.map((c: { id: string }) => c.id)).toContain(item.id);
    expect((await call("GET", `${base()}/${item.id}`, admin)).json()).toEqual(item);

    const patched = await call("PATCH", `${base()}/${item.id}`, admin, {
      name: "billing-2", config: { opaque: false, attributeMap: { plan: "plan" } }, enabled: false,
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ name: "billing-2", enabled: false, config: { opaque: false, attributeMap: { plan: "plan" } } });
    expect((await call("PATCH", `${base()}/${item.id}`, admin, {})).statusCode).toBe(400);
    expect((await call("PATCH", `${base()}/${item.id}`, admin, { config: { bogus: 1 } })).statusCode).toBe(400);

    expect((await call("DELETE", `${base()}/${item.id}`, admin)).statusCode).toBe(204);
    expect((await call("GET", `${base()}/${item.id}`, admin)).statusCode).toBe(404);
    expect((await call("DELETE", `${base()}/${item.id}`, admin)).statusCode).toBe(404);
    expect((await audit("connector.created", item.id))).toHaveLength(1);
    expect((await audit("connector.updated", item.id))).toHaveLength(1);
    expect((await audit("connector.deleted", item.id))).toHaveLength(1);
  });

  it("rejects bad input with stable problem codes", async () => {
    const badType = await call("POST", base(), admin, body("x", { type: "mystery" }));
    expect(badType.statusCode).toBe(400);
    expect(badType.json().code).toBe("invalid_request");
    const badConfig = await call("POST", base(), admin, body("x", { config: { bogus: true } }));
    expect(badConfig.statusCode).toBe(400);
    expect(badConfig.json().detail).toMatch(/Stripe config only accepts/);
    expect((await call("POST", base(), admin, body("x", { credentials: {} }))).statusCode).toBe(400);
    expect((await call("POST", base(), admin, body("x", { credentials: { token: SECRET, extra: { a: 1 } } }))).statusCode).toBe(400);
    expect((await call("POST", base(), admin, { ...body("x"), surprise: 1 })).statusCode).toBe(400);
    expect((await call("GET", `${base()}/not-a-uuid`, admin)).statusCode).toBe(400);
  });

  it("rejects a duplicate name within a project but allows it in another", async () => {
    expect((await call("POST", base(), admin, body("dup"))).statusCode).toBe(201);
    const second = await call("POST", base(), admin, body("dup"));
    expect(second.statusCode).toBe(409);
    expect(second.json().code).toBe("connector_name_conflict");
    expect((await call("POST", base("acme", "mobile"), orgWide, body("dup"))).statusCode).toBe(201);
    const id = await created("dup-other");
    expect((await call("PATCH", `${base()}/${id}`, admin, { name: "dup" })).json().code).toBe("connector_name_conflict");
  });

  it("requires an admin token on the project", async () => {
    expect((await call("GET", base(), reader)).statusCode).toBe(403);
    expect((await call("POST", base(), reader, body("nope"))).statusCode).toBe(403);
    expect((await call("GET", `${base()}/connector-types`, reader)).statusCode).toBe(403);
    expect((await server.inject({ method: "GET", url: base() })).statusCode).toBe(401);
    // A project-restricted admin cannot reach another project.
    expect((await call("GET", base("acme", "mobile"), admin)).json().code).toBe("project_forbidden");
  });

  it("isolates projects and organizations", async () => {
    const id = await created("isolated");
    const mobile = await call("GET", base("acme", "mobile"), orgWide);
    expect(mobile.json().items.map((c: { id: string }) => c.id)).not.toContain(id);
    expect((await call("GET", `${base("acme", "mobile")}/${id}`, orgWide)).statusCode).toBe(404);
    expect((await call("PATCH", `${base("acme", "mobile")}/${id}`, orgWide, { enabled: false })).statusCode).toBe(404);
    expect((await call("DELETE", `${base("acme", "mobile")}/${id}`, orgWide)).statusCode).toBe(404);
    expect((await call("POST", `${base("acme", "mobile")}/${id}/check`, orgWide)).statusCode).toBe(404);
    expect((await call("GET", base("acme"), other)).json().code).toBe("tenant_forbidden");
    expect((await call("GET", `${base("other")}/${id}`, other)).statusCode).toBe(404);
    expect((await call("GET", base("other"), other)).json().items).toEqual([]);
    // Row-level security holds even without the route's own filters.
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.org_id', $1, true)", [otherId]);
      expect((await client.query("select id from connectors")).rowCount).toBe(0);
      await expect(client.query(
        "insert into connectors (org_id, project_id, connector_type, name, credentials_sealed) values ($1, $2, 'stripe', 'x', $3)",
        [acmeId, (await owner.query("select id from projects where org_id = $1 limit 1", [acmeId])).rows[0].id,
          Buffer.concat([Buffer.from([1]), randomBytes(40)])])).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("answers 503 without an encryption key but still reads and deletes", async () => {
    const id = await created("keyless");
    const create = await call("POST", base(), admin, body("no-key"), {}, keyless);
    expect(create.statusCode).toBe(503);
    expect(create.json().code).toBe("connector_encryption_unavailable");
    const rotate = await call("PATCH", `${base()}/${id}`, admin, { credentials: { token: ROTATED } }, {}, keyless);
    expect(rotate.statusCode).toBe(503);
    expect((await call("PATCH", `${base()}/${id}`, admin, { enabled: false }, {}, keyless)).statusCode).toBe(200);
    expect((await call("GET", `${base()}/${id}`, admin, undefined, {}, keyless)).statusCode).toBe(200);
    expect((await call("POST", `${base()}/${id}/check`, admin, undefined, {}, keyless)).statusCode).toBe(503);
    expect((await call("DELETE", `${base()}/${id}`, admin, undefined, {}, keyless)).statusCode).toBe(204);
  });

  it("rotates credentials, auditing without leaking", async () => {
    const id = await created("rotating");
    const before = (await owner.query("select credentials_sealed from connectors where id = $1", [id])).rows[0].credentials_sealed as Buffer;
    expect(before.includes(Buffer.from(SECRET))).toBe(false);
    const rotated = await call("PATCH", `${base()}/${id}`, admin, { credentials: { token: ROTATED } });
    expect(rotated.statusCode).toBe(200);
    const after = (await owner.query("select credentials_sealed from connectors where id = $1", [id])).rows[0].credentials_sealed as Buffer;
    expect(after.equals(before)).toBe(false);
    expect(openCredentials(key, acmeId, (await owner.query("select project_id from connectors where id = $1", [id])).rows[0].project_id, id, after))
      .toEqual({ token: ROTATED });
    const events = await audit("connector.credentials_rotated", id);
    expect(events).toHaveLength(1);
    expect(events[0].actor_kind).toBe("token");
    expect(await audit("connector.updated", id)).toHaveLength(0);
  });

  it("checks credentials with an injected fetch and maps failures to codes", async () => {
    const id = await created("checked");
    upstream = () => Response.json({ object: "list", has_more: false, data: [] });
    seen.length = 0;
    const ok = await call("POST", `${base()}/${id}/check`, admin);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.auth).toBe(`Bearer ${SECRET}`);

    upstream = () => new Response(JSON.stringify({ error: { message: `bad key ${SECRET}` } }), { status: 401 });
    const denied = await call("POST", `${base()}/${id}/check`, admin);
    expect(denied.statusCode).toBe(200);
    expect(denied.json()).toEqual({ ok: false, code: "auth_failed" });

    const events = await audit("connector.checked", id);
    expect(events.map((e) => e.data)).toEqual([
      expect.objectContaining({ ok: true, type: "stripe" }),
      expect.objectContaining({ ok: false, code: "auth_failed" }),
    ]);
    expect((await call("POST", `${base()}/${id}/check`, reader)).statusCode).toBe(403);
  });

  it("replays an idempotent create and rejects a changed body", async () => {
    const headers = { "idempotency-key": "create-1" };
    const first = await call("POST", base(), admin, body("idem"), headers);
    const again = await call("POST", base(), admin, body("idem"), headers);
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect((await owner.query("select 1 from connectors where name = 'idem'")).rowCount).toBe(1);
    const changed = await call("POST", base(), admin, body("idem-2"), headers);
    expect(changed.statusCode).toBe(409);
    expect(changed.json().code).toBe("idempotency_conflict");
  });

  it("pages runs newest first", async () => {
    const id = await created("runs");
    const projectId = (await owner.query("select project_id from connectors where id = $1", [id])).rows[0].project_id;
    for (let i = 0; i < 3; i++) {
      await owner.query(
        `insert into connector_runs (connector_id, org_id, project_id, started_at, finished_at, status, items_seen, items_new)
         values ($1, $2, $3, now() - make_interval(mins => $4), now(), 'succeeded', $4, 1)`, [id, acmeId, projectId, i + 1]);
    }
    const first = await call("GET", `${base()}/${id}/runs?limit=2`, admin);
    expect(first.json().items.map((r: { itemsSeen: number }) => r.itemsSeen)).toEqual([1, 2]);
    expect(first.json().items[0]).toMatchObject({ status: "succeeded", itemsNew: 1, errorCode: null });
    const next = await call("GET", `${base()}/${id}/runs?limit=2&cursor=${first.json().nextCursor}`, admin);
    expect(next.json().items.map((r: { itemsSeen: number }) => r.itemsSeen)).toEqual([3]);
    expect(next.json().nextCursor).toBeNull();
    expect((await call("GET", `${base()}/${id}/runs?cursor=bad`, admin)).statusCode).toBe(400);
    expect((await call("GET", `${base()}/${randomUuid()}/runs`, admin)).statusCode).toBe(404);
  });

  it("never leaks a credential in responses, logs or audit data", async () => {
    // Force an error path with the secret in the request too.
    await call("POST", base(), admin, body("leak", { config: { bogus: SECRET } }));
    await call("POST", base(), admin, body("leak", { type: SECRET }));
    const dump = [...captured, ...logs, JSON.stringify((await owner.query("select * from audit_events")).rows)].join("\n");
    for (const value of [SECRET, ROTATED, EXTRA_SECRET]) expect(dump).not.toContain(value);
    expect(dump).not.toContain("credentials_sealed");
    expect(logs.length).toBeGreaterThan(0);
  });
});

function randomUuid(): string {
  return crypto.randomUUID();
}
