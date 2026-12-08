import { randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Pool, type PoolClient } from "pg";
import { SCOPES, sha256, type Scope } from "./auth.js";
import { databaseCode, setTenant, transaction } from "./db.js";
import { ORG_SLUG, PROJECT_SLUG } from "./validation.js";

async function createToken(
  client: PoolClient, orgId: string, projectId: string | null, scopes: Scope[], days: number,
): Promise<string> {
  if (!scopes.length || scopes.some((scope) => !SCOPES.includes(scope))) throw new Error("Invalid token scopes");
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("Token lifetime must be 1 to 365 days");
  const id = randomUUID();
  const token = `dvn_${id}.${orgId}.${randomBytes(32).toString("base64url")}`;
  await client.query(
    `insert into api_tokens (id, org_id, name, kind, prefix, token_hash, scopes, project_ids, expires_at)
     values ($1, $2, $3, 'service', $4, $5, $6, $7, statement_timestamp() + make_interval(days => $8))`,
    [id, orgId, projectId === null ? "Operator token" : "Project token", token.slice(0, 12),
      sha256(token), scopes, projectId === null ? null : [projectId], days],
  );
  return token;
}

export async function issueToken(pool: Pool, orgId: string, projectId: string | null, scopes: Scope[], days = 30): Promise<string> {
  return transaction(pool, async (client) => {
    await setTenant(client, orgId);
    if (projectId !== null) {
      const project = await client.query("select id from projects where org_id = $1 and id = $2", [orgId, projectId]);
      if (!project.rowCount) throw new Error("Project does not exist in the organization");
    }
    return createToken(client, orgId, projectId, scopes, days);
  });
}

export async function bootstrap(pool: Pool, org: string, project: string, scopes: Scope[], days = 30, orgWide = false) {
  if (!ORG_SLUG.test(org) || !PROJECT_SLUG.test(project)) throw new Error("Invalid org or project slug");
  return transaction(pool, async (client) => {
    // Use existing org/project rows when minting a new token. The operator's
    // database login can bypass RLS to resolve an existing org.
    await client.query("select pg_advisory_xact_lock(184301, 2)");
    const existing = await client.query<{ id: string }>("select id from orgs where slug = $1", [org]);
    const orgId = existing.rows[0]?.id ?? randomUUID();
    await setTenant(client, orgId);
    await client.query("insert into orgs (id, slug, name) values ($1, $2, $2) on conflict (id) do nothing", [orgId, org]);
    await client.query(
      "insert into projects (org_id, slug) values ($1, $2) on conflict (org_id, slug) do nothing", [orgId, project],
    );
    const found = await client.query<{ id: string }>("select id from projects where org_id = $1 and slug = $2", [orgId, project]);
    const projectId = found.rows[0]!.id;
    // Token sign-in (F-05) needs an organization-wide admin token; project tokens cannot start a session.
    const token = await createToken(client, orgId, orgWide ? null : projectId, scopes, days);
    return { orgId, projectId, token };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const connectionString = process.env.DATABASE_ADMIN_URL;
  const [org, project, scopes = "promises:read,promises:write,admin", days = "30", wide] = process.argv.slice(2);
  if (!connectionString || !org || !project || !ORG_SLUG.test(org) || !PROJECT_SLUG.test(project)
    || !scopes.split(",").every((scope) => SCOPES.includes(scope as Scope)) || !/^\d+$/.test(days)
    || Number(days) < 1 || Number(days) > 365 || (wide !== undefined && wide !== "org-wide") || process.argv.length > 7) {
    console.error("Set DATABASE_ADMIN_URL and run bootstrap <org> <project> [comma-separated scopes] [lifetime in days, 1–365] [org-wide]");
    process.exitCode = 1;
  } else {
    const pool = new Pool({ connectionString });
    try {
      const { token } = await bootstrap(pool, org, project, scopes.split(",") as Scope[], Number(days), wide === "org-wide");
      console.log(token);
    } catch (error) {
      console.error(`Bootstrap failed (${databaseCode(error) ?? "connection or configuration error"})`);
      process.exitCode = 1;
    } finally {
      await pool.end();
    }
  }
}
