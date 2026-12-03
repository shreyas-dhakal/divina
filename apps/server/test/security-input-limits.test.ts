import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap } from "../src/bootstrap.js";
import { migrate } from "../src/migrate.js";
import { buildServer } from "../src/server.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for security tests in CI");
const ignorePoolError = (): void => {};

// @divina/spec parses PROMISES.md lines with `(.*?)\s*$`, which is quadratic on a long
// run of whitespace. One 60 KiB request blocked the single-threaded server for ~1.5 s
// (and ~3 s through the server's own heading scan), which stalls every tenant.
describe.skipIf(!databaseUrl)("request parsing stays linear (docs/security/server-review.md, F-01)", () => {
  const suffix = randomBytes(6).toString("hex");
  const db = `divina_sec_limits_${suffix}`;
  const role = `divina_sec_limits_${suffix}`;
  let control: Pool;
  let owner: Pool;
  let pool: Pool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let token: string;
  const project = "/v1/orgs/acme/projects/web";

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    const password = randomBytes(15).toString("hex");
    control = new Pool({ connectionString: url.href });
    control.on("error", ignorePoolError);
    await control.query(`create database ${db}`);
    await control.query(`create role ${role} login password '${password}'`);
    url.pathname = `/${db}`;
    owner = new Pool({ connectionString: url.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await owner.query(`grant usage on schema public to ${role};
      grant select, insert, update, delete on all tables in schema public to ${role};
      grant usage, select on all sequences in schema public to ${role}`);
    url.username = role;
    url.password = password;
    pool = new Pool({ connectionString: url.href, max: 2 });
    pool.on("error", ignorePoolError);
    app = await buildServer(pool, { logger: false });
    token = (await bootstrap(owner, "acme", "web", ["admin", "promises:write", "sync:write"])).token;
  }, 20_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await owner?.end();
    await control?.query(`drop database if exists ${db} with (force)`);
    await control?.query(`drop role if exists ${role}`);
    await control?.end();
  });

  const send = (method: "POST", url: string, payload: string | object, type = "application/json") =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "content-type": type }, payload });

  it("rejects a long whitespace run in an imported PROMISES.md quickly", async () => {
    const started = performance.now();
    const response = await send("POST", `${project}/sync/import`, "## a" + " ".repeat(60_000) + "x\n", "text/markdown");
    const elapsed = performance.now() - started;
    expect(response.statusCode).toBe(400);
    expect(response.json().detail).toMatch(/whitespace/i);
    expect(elapsed).toBeLessThan(400);
  });

  it("rejects a long whitespace run in a published promise quickly", async () => {
    const started = performance.now();
    const response = await send("POST", `${project}/promises`, {
      id: "spaced", promise: "x" + " ".repeat(30_000) + "x", source: "Terms 4", severity: "review",
    });
    const elapsed = performance.now() - started;
    expect(response.statusCode).toBe(400);
    expect(response.json().detail).toMatch(/whitespace/i);
    expect(elapsed).toBeLessThan(400);
  });

  it("still accepts ordinary promise text with spaces", async () => {
    const response = await send("POST", `${project}/promises`, {
      id: "ordinary", promise: "Refunds  are   available within 30 days.", source: "Terms 4", severity: "review",
    });
    expect(response.statusCode).toBe(201);
  });
});
