import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap, issueToken } from "../src/bootstrap.js";
import { migrate } from "../src/migrate.js";
import { buildServer } from "../src/server.js";
import { humanSession } from "./human.js";
import { installRuntimeGrants } from "./runtime-grants.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for server tests in CI");
if (!databaseUrl) console.warn("Skipping session tests because DATABASE_URL is unset");
const ignorePoolError = (): void => {};
const record = { id: "refunds", promise: "Refunds within 30 days.", source: "Terms 4", severity: "review" };

describe.skipIf(!databaseUrl)("human sessions with PostgreSQL (F-05)", () => {
  const suffix = randomBytes(6).toString("hex");
  const database = `divina_ses_${suffix}`;
  const role = `divina_ses_app_${suffix}`;
  const logs: string[] = [];
  const auth = (credential: string) => ({ authorization: `Bearer ${credential}` });
  const org = "/v1/orgs/acme";
  const project = `${org}/projects/web`;
  let server: Awaited<ReturnType<typeof buildServer>>;
  let strict: Awaited<ReturnType<typeof buildServer>>;
  let pool: Pool;
  let owner: Pool;
  let control: Pool;
  let orgId: string;
  let adminToken: string; // org-wide admin: may sign in
  let projectToken: string; // project-restricted admin + promises:write: may not
  let writerToken: string; // admin-less promises:write
  let readerToken: string;
  let otherAdminToken: string;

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
    const acme = await bootstrap(owner, "acme", "web", ["promises:read", "promises:write", "admin"]);
    orgId = acme.orgId;
    projectToken = acme.token;
    adminToken = await issueToken(owner, orgId, null, ["admin", "promises:write", "promises:read"]);
    writerToken = await issueToken(owner, orgId, null, ["promises:write"]);
    readerToken = await issueToken(owner, orgId, acme.projectId, ["promises:read"]);
    const other = await bootstrap(owner, "other", "web", ["admin"]);
    otherAdminToken = await issueToken(owner, other.orgId, null, ["admin"]);
    server = await buildServer(pool, {
      logger: { level: "trace", stream: { write: (line: string) => logs.push(line) } },
      sessions: { ttlSeconds: 3600, signInPerAddress: 10_000, signInPerOrg: 10_000 },
    });
    strict = await buildServer(pool, { logger: false, sessions: { signInPerAddress: 3, signInPerOrg: 100 } });
  }, 30_000);

  afterAll(async () => {
    await server?.close();
    await strict?.close();
    await pool?.end();
    await owner?.end();
    await control?.query(`drop database if exists ${database} with (force)`);
    await control?.query(`drop role if exists ${role}`);
    await control?.end();
  });

  const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, credential?: string, payload?: object, app = server) =>
    app.inject({ method, url, headers: credential ? auth(credential) : {}, payload });
  const signIn = (credential?: string, url = `${org}/auth/token-signin`, app = server) => call("POST", url, credential, undefined, app);
  async function newSession(token = adminToken) {
    const response = await signIn(token);
    expect(response.statusCode, response.body).toBe(201);
    return response.json() as { session: string; id: string; expiresAt: string; user: { id: string; role: string } };
  }

  describe("token sign-in", () => {
    it("mints a session for an org-wide admin token and only shows the secret once", async () => {
      const response = await signIn(adminToken);
      expect(response.statusCode, response.body).toBe(201);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = response.json();
      expect(body.session).toMatch(/^dvs_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
      expect(body.user.role).toBe("admin");
      expect(Date.parse(body.expiresAt) - Date.now()).toBeLessThanOrEqual(3_600_000);
      const stored = await owner.query("select secret_hash, source, issuer_token_id from approval_sessions where id = $1", [body.id]);
      expect(stored.rows[0].secret_hash.length).toBe(32);
      expect(stored.rows[0]).toMatchObject({ source: "token" });
      expect(JSON.stringify((await owner.query("select * from approval_sessions where id = $1", [body.id])).rows)).not.toContain(body.session.split(".")[1]);
      expect(logs.join("")).not.toContain(body.session.split(".")[1]);
    });

    it("refuses tokens that are not org-wide admins, expired or revoked ones, and other orgs", async () => {
      for (const token of [projectToken, writerToken, readerToken]) {
        const response = await signIn(token);
        expect(response.statusCode, token.slice(0, 12)).toBe(403);
      }
      expect((await signIn(projectToken)).json().code).toBe("project_forbidden");
      expect((await signIn(readerToken)).json().code).toBe("insufficient_scope");
      expect((await signIn(otherAdminToken)).json().code).toBe("tenant_forbidden");
      expect((await signIn()).statusCode).toBe(401);
      expect((await signIn("dvn_nonsense")).statusCode).toBe(401);
      expect((await signIn((await newSession()).session)).statusCode).toBe(401); // a session cannot mint a session
      const doomed = await issueToken(owner, orgId, null, ["admin"]);
      await owner.query("update api_tokens set revoked_at = now() where id = $1", [doomed.slice(4, 40)]);
      expect((await signIn(doomed)).statusCode).toBe(401);
      const lapsed = await issueToken(owner, orgId, null, ["admin"]);
      await owner.query("update api_tokens set expires_at = now() - interval '1 second' where id = $1", [lapsed.slice(4, 40)]);
      expect((await signIn(lapsed)).statusCode).toBe(401);
      expect((await signIn(adminToken, "/v1/orgs/bad%20slug/auth/token-signin")).statusCode).toBe(400);
    });

    it("cannot be called through the database function by the runtime role with a weak token", async () => {
      const weak = writerToken.slice(4, 40);
      const client = await pool.connect();
      try {
        await expect(client.query("select * from issue_token_session($1, $2, $3, 3600)", [orgId, weak, Buffer.alloc(32, 1)]))
          .rejects.toMatchObject({ code: "42501" });
        await expect(client.query("select * from issue_token_session($1, $2, $3, null)", [orgId, adminToken.slice(4, 40), Buffer.alloc(32, 1)]))
          .rejects.toMatchObject({ code: "22023" });
        await expect(client.query("insert into users (email) values ('x@example.test')")).rejects.toThrow();
        await expect(client.query("insert into memberships values ($1, gen_random_uuid(), 'admin')", [orgId])).rejects.toThrow();
      } finally {
        client.release();
      }
    });

    it("can be disabled for deployments that moved to an identity provider", async () => {
      const off = await buildServer(pool, { logger: false, sessions: { auth: { tokenSignIn: false, oidc: null } } });
      try {
        expect((await signIn(adminToken, undefined, off)).json().code).toBe("signin_disabled");
      } finally {
        await off.close();
      }
    });
  });

  describe("lifecycle", () => {
    it("authenticates, reports itself, and ends at logout", async () => {
      const { session, id, user } = await newSession();
      const me = await call("GET", `${org}/auth/session`, session);
      expect(me.statusCode, me.body).toBe(200);
      expect(me.json()).toMatchObject({ id, userId: user.id, role: "admin", source: "token", rotatedAt: null });
      const out = await call("POST", `${org}/auth/logout`, session);
      expect(out.statusCode).toBe(200);
      expect(out.json()).toEqual({ revoked: true });
      expect((await call("GET", `${org}/auth/session`, session)).statusCode).toBe(401);
      expect((await call("POST", `${org}/auth/logout`, session)).statusCode).toBe(401);
      expect((await call("POST", project + "/promises", session, { ...record, id: "after-logout" })).statusCode).toBe(401);
    });

    it("rotates the secret in place: the old one dies, the expiry does not move", async () => {
      const first = await newSession();
      const rotated = await call("POST", `${org}/auth/session/rotate`, first.session);
      expect(rotated.statusCode, rotated.body).toBe(200);
      const next = rotated.json();
      expect(next.session).not.toBe(first.session);
      expect(next.id).toBe(first.id);
      expect(next.expiresAt).toBe(first.expiresAt);
      expect((await call("GET", `${org}/auth/session`, first.session)).statusCode).toBe(401);
      const me = await call("GET", `${org}/auth/session`, next.session);
      expect(me.statusCode).toBe(200);
      expect(me.json().rotatedAt).not.toBeNull();
      const rows = await owner.query("select count(*)::int as n from approval_sessions where id = $1", [first.id]);
      expect(rows.rows[0].n).toBe(1);
    });

    it("accepts only one rotation of a bearer even when both requests have already authenticated", async () => {
      const first = await newSession();
      const lock = await owner.connect();
      const rotate = () => call("POST", `${org}/auth/session/rotate`, first.session);
      let pending: Promise<Awaited<ReturnType<typeof rotate>>[]> | undefined;
      try {
        await lock.query("begin");
        await lock.query("select id from approval_sessions where id = $1 for update", [first.id]);
        pending = Promise.all([rotate(), rotate()]);
        const blocked = async () => (await owner.query<{ total: number }>(`
          select count(*)::int as total from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and query like '%update approval_sessions set secret_hash%'
        `)).rows[0]!.total;
        const deadline = Date.now() + 6000;
        while (await blocked() < 2 && Date.now() < deadline) await delay(15);
        expect(await blocked()).toBe(2);
      } finally {
        await lock.query("rollback");
        lock.release();
        await pending;
      }
      const results = (await pending!).sort((left, right) => left.statusCode - right.statusCode);
      expect(results.map((response) => response.statusCode)).toEqual([200, 401]);
      expect(results[1]!.json().code).toBe("invalid_session");
      expect((await call("GET", `${org}/auth/session`, results[0]!.json().session)).statusCode).toBe(200);
    }, 15_000);

    it("expires: an expired session is refused everywhere", async () => {
      const { session, id } = await newSession();
      await owner.query("update approval_sessions set expires_at = now() - interval '1 second' where id = $1", [id]);
      expect((await call("GET", `${org}/auth/session`, session)).statusCode).toBe(401);
      expect((await call("GET", `${org}/tokens`, session)).statusCode).toBe(401);
      expect((await call("POST", `${org}/auth/session/rotate`, session)).statusCode).toBe(401);
    });

    it("dies with the token that created it", async () => {
      const issuer = await issueToken(owner, orgId, null, ["admin"]);
      const { session, id } = await newSession(issuer);
      expect((await call("GET", `${org}/auth/session`, session)).statusCode).toBe(200);
      await owner.query("update api_tokens set revoked_at = now() where id = $1", [issuer.slice(4, 40)]);
      expect((await call("GET", `${org}/auth/session`, session)).statusCode).toBe(401);
      const admin = await newSession();
      const list = await call("GET", `${org}/sessions`, admin.session);
      expect(list.statusCode).toBe(200);
      expect(list.json().items.map((item: { id: string }) => item.id)).not.toContain(id);
    });

    it("is bound to its organization", async () => {
      const { session } = await newSession();
      expect((await call("GET", "/v1/orgs/other/auth/session", session)).statusCode).toBe(403);
      expect((await call("GET", "/v1/orgs/other/tokens", session)).statusCode).toBe(403);
    });

    it("lets an administrator list and revoke sessions, and nobody else", async () => {
      const victim = await newSession();
      const admin = await newSession();
      const list = await call("GET", `${org}/sessions`, admin.session);
      expect(list.statusCode, list.body).toBe(200);
      expect(list.body).not.toMatch(/secret|dvs_/);
      expect(list.json().items.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining([victim.id, admin.id]));
      const revoked = await call("DELETE", `${org}/sessions/${victim.id}`, admin.session);
      expect(revoked.statusCode, revoked.body).toBe(200);
      expect((await call("GET", `${org}/auth/session`, victim.session)).statusCode).toBe(401);
      expect((await call("DELETE", `${org}/sessions/${victim.id}`, admin.session)).statusCode).toBe(404);
      expect((await call("DELETE", `${org}/sessions/not-a-uuid`, admin.session)).statusCode).toBe(400);
      expect((await call("GET", `${org}/sessions`, adminToken)).json().code).toBe("human_required");
      const editor = await humanSession(owner, orgId, "editor");
      expect((await call("GET", `${org}/sessions`, editor)).statusCode).toBe(403);
      expect((await call("DELETE", `${org}/sessions/${admin.id}`, editor)).statusCode).toBe(403);
      expect((await call("GET", `${org}/auth/session`, admin.session)).statusCode).toBe(200);
    });

    it("records issue, rotation and revocation in the hash-chained audit log, never the secret", async () => {
      const { session, id, user } = await newSession();
      const rotated = (await call("POST", `${org}/auth/session/rotate`, session)).json();
      await call("POST", `${org}/auth/logout`, rotated.session);
      const events = await owner.query(
        "select action, actor_kind, data::text as data from audit_events where subject_kind = 'session' and subject_id = $1 order by seq", [id]);
      expect(events.rows.map((row) => row.action)).toEqual(["session.issued", "session.rotated", "session.revoked"]);
      expect(events.rows[0].actor_kind).toBe("token");
      expect(events.rows[1].actor_kind).toBe("user");
      expect(JSON.stringify(events.rows)).toContain(user.id);
      expect(JSON.stringify(events.rows)).not.toContain(session.split(".")[1]);
      const verify = await owner.query("select verify_audit_chain($1) as valid", [orgId]);
      expect(verify.rows[0].valid).toBe(true);
    });
  });

  describe("operator writes need a human session with the right role", () => {
    const csv = (credential: string) => server.inject({
      method: "POST", url: `${org}/accounts/import`, headers: { ...auth(credential), "content-type": "text/csv" }, payload: "id,plan\nacct-1,annual\n",
    });

    it("refuses every API token, however strong, with human_required", async () => {
      for (const token of [projectToken, adminToken, writerToken]) {
        for (const response of [
          await call("POST", `${project}/promises`, token, record),
          await call("PUT", `${project}/promises/refunds`, token, record),
          await call("POST", `${project}/sources`, token, { title: "t", kind: "terms", text: "x" }),
          await call("POST", `${project}/sources/00000000-0000-4000-8000-000000000000/extract`, token, {}),
          await call("PATCH", `${project}/candidates/00000000-0000-4000-8000-000000000000`, token, {}),
          await call("POST", `${project}/candidates/00000000-0000-4000-8000-000000000000/confirm`, token, {}),
          await call("POST", `${project}/candidates/00000000-0000-4000-8000-000000000000/reject`, token, {}),
          await csv(token),
          await call("GET", `${org}/tokens`, token),
          await call("POST", `${org}/tokens`, token, { name: "n", kind: "ci", scopes: ["promises:read"] }),
          await call("DELETE", `${org}/tokens/00000000-0000-4000-8000-000000000000`, token),
        ]) {
          expect(response.statusCode, response.body).toBe(403);
          expect(response.json().code).toBe("human_required");
        }
      }
      expect((await owner.query("select count(*)::int as n from promises where slug = 'refunds'")).rows[0].n).toBe(0);
      expect((await owner.query("select count(*)::int as n from accounts")).rows[0].n).toBe(0);
    });

    it("gates by role: editors publish, only administrators import accounts and manage tokens", async () => {
      const editor = await humanSession(owner, orgId, "editor");
      const admin = await humanSession(owner, orgId, "admin");
      const viewer = await humanSession(owner, orgId, "viewer");
      const approver = await humanSession(owner, orgId, "approver");
      for (const lowly of [viewer, approver]) {
        const denied = await call("POST", `${project}/promises`, lowly, record);
        expect(denied.statusCode).toBe(403);
        expect(denied.json().code).toBe("insufficient_role");
      }
      const created = await call("POST", `${project}/promises`, editor, record);
      expect(created.statusCode, created.body).toBe(201);
      expect((await call("PUT", `${project}/promises/refunds`, editor, { ...record, promise: "Refunds within 45 days." })).statusCode).toBe(200);
      expect((await csv(editor)).json().code).toBe("insufficient_role");
      expect((await csv(admin)).statusCode).toBe(200);
      expect((await call("GET", `${org}/tokens`, editor)).json().code).toBe("admin_required");
      expect((await call("GET", `${org}/tokens`, admin)).statusCode).toBe(200);
      const audit = await owner.query("select actor_kind from audit_events where action = 'promise.created' and subject_id = (select id::text from promises where slug = 'refunds')");
      expect(audit.rows[0].actor_kind).toBe("user");
    });

    it("keeps machine routes for tokens; a session may read promises and findings and request exceptions", async () => {
      const { session } = await newSession();
      expect((await call("GET", `${project}/promises`, session)).statusCode).toBe(200); // a person may read
      expect((await call("GET", `${project}/promises`, readerToken)).statusCode).toBe(200);
      expect((await call("GET", `${project}/findings`, session)).statusCode).toBe(200); // the web findings views
      expect((await call("POST", `${project}/sync/import`, session, { promises: [] })).statusCode).toBe(403);
      expect((await call("POST", `${project}/findings`, session, {})).json().code).toBe("token_required");
      expect((await call("GET", `${org}/impact`, session)).statusCode).toBe(403);
      // A person can request an exception (here the body is empty, so it is rejected as invalid, not as forbidden).
      expect((await call("POST", `${org}/approvals`, session, {})).statusCode).toBe(400);
      const viewer = await humanSession(owner, orgId, "viewer");
      expect((await call("POST", `${org}/approvals`, viewer, {})).statusCode).toBe(403);
    });

    it("lets a sync:write token keep replacing anchors, and refuses promises:write alone", async () => {
      const editor = await humanSession(owner, orgId, "editor");
      expect((await call("POST", `${project}/promises`, editor, { ...record, id: "anchored" })).statusCode).toBe(201);
      const sync = await issueToken(owner, orgId, null, ["sync:write"]);
      const put = (credential: string) => server.inject({
        method: "PUT", url: `${project}/promises/anchored/anchors`, headers: { ...auth(credential), "if-match": '"1"' }, payload: { anchors: { files: ["src/**"] } },
      });
      expect((await put(writerToken)).statusCode).toBe(403);
      expect((await put(sync)).statusCode).toBe(200);
      const viewer = await humanSession(owner, orgId, "viewer");
      expect((await server.inject({ method: "PUT", url: `${project}/promises/anchored/anchors`,
        headers: { ...auth(viewer), "if-match": '"2"' }, payload: { anchors: { files: ["lib/**"] } } })).statusCode).toBe(403);
      expect((await server.inject({ method: "PUT", url: `${project}/promises/anchored/anchors`,
        headers: { ...auth(editor), "if-match": '"2"' }, payload: { anchors: { files: ["lib/**"] } } })).statusCode).toBe(200);
    });
  });

  describe("dedicated sign-in rate limit", () => {
    it("limits sign-in attempts per address without spending the API budget", async () => {
      const attempts = [];
      for (let attempt = 0; attempt < 5; attempt++) attempts.push((await signIn("dvn_wrong", undefined, strict)).statusCode);
      expect(attempts).toEqual([401, 401, 401, 429, 429]);
      const limited = await signIn(adminToken, undefined, strict);
      expect(limited.statusCode).toBe(429);
      expect(limited.json().code).toBe("rate_limited");
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
      // Ordinary API traffic from the same address is unaffected.
      expect((await call("GET", `${project}/promises`, readerToken, undefined, strict)).statusCode).toBe(200);
    });

    it("limits per organization selector as well", async () => {
      const app = await buildServer(pool, { logger: false, sessions: { signInPerAddress: 100, signInPerOrg: 2 } });
      try {
        const codes = [];
        for (let attempt = 0; attempt < 4; attempt++) codes.push((await signIn("dvn_wrong", undefined, app)).statusCode);
        expect(codes).toEqual([401, 401, 429, 429]);
      } finally {
        await app.close();
      }
    });
  });
});
