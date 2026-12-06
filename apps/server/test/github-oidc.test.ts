import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sha256 } from "../src/auth.js";
import { bootstrap } from "../src/bootstrap.js";
import { githubOidcVerifier, readGitHubOidcConfig } from "../src/github-oidc.js";
import { migrate } from "../src/migrate.js";
import { buildServer } from "../src/server.js";
import { installRuntimeGrants } from "./runtime-grants.js";

const issuer = "https://token.actions.githubusercontent.com";
const audience = "https://divina.example";
const identity = {
  repository: "example/app",
  repository_id: "12345",
  ref: "refs/heads/main",
  workflow_ref: "example/app/.github/workflows/divina.yml@refs/heads/main",
  event_name: "pull_request_target",
};
const mapping = {
  repository: identity.repository,
  repositoryId: identity.repository_id,
  ref: identity.ref,
  workflowRef: identity.workflow_ref,
  eventName: identity.event_name,
  orgId: randomUUID(),
  projectId: randomUUID(),
  scopes: ["promises:read", "findings:write"],
};
const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = { keys: [{ ...key.publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256", use: "sig" }] };

function assertion(overrides: { iss?: string; aud?: string; exp?: number } & Record<string, unknown> = {}, signer = key.privateKey) {
  return new SignJWT({ ...identity, ...overrides })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setIssuer(overrides.iss ?? issuer)
    .setAudience(overrides.aud ?? audience)
    .setIssuedAt()
    .setExpirationTime(overrides.exp ?? "5m")
    .sign(signer);
}

function verifier() {
  const getKeys = vi.fn(async (_url: Parameters<typeof fetch>[0]) => Response.json(jwks));
  const config = readGitHubOidcConfig(audience, JSON.stringify([mapping]))!;
  return { verify: githubOidcVerifier(config, getKeys), getKeys };
}

describe("GitHub Actions OIDC", () => {
  it("uses only the pinned JWKS and caches keys across verification calls", async () => {
    const { verify, getKeys } = verifier();
    expect(await verify(await assertion())).toEqual(mapping);
    expect(await verify(await assertion())).toEqual(mapping);
    expect(getKeys).toHaveBeenCalledTimes(1);
    expect(String(getKeys.mock.calls[0]?.[0])).toBe(`${issuer}/.well-known/jwks`);
  });

  it.each([
    { iss: "https://other.example" }, { aud: "https://other.example" },
    { exp: 1 }, { nbf: 4_000_000_000 },
  ])("rejects invalid JWT claims %j", async (override) => {
    const { verify } = verifier();
    await expect(verify(await assertion(override))).rejects.toMatchObject({ status: 401 });
  });

  it.each([
    { repository: "example/fork" }, { repository_id: "99999" },
    { ref: "refs/heads/untrusted" }, { event_name: "pull_request" },
    { workflow_ref: "example/app/.github/workflows/another.yml@refs/heads/main" },
    { job_workflow_ref: "example/app/.github/workflows/another.yml@refs/heads/main" },
  ])("denies the unmapped workflow identity %j", async (override) => {
    const { verify } = verifier();
    await expect(verify(await assertion(override))).rejects.toMatchObject({ status: 403 });
  });

  it("rejects a JWT signed with a different key", async () => {
    const { verify } = verifier();
    const wrongKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    await expect(verify(await assertion({}, wrongKey))).rejects.toMatchObject({ status: 401 });
  });

  it("rejects unsafe, ambiguous or incomplete configuration at startup", () => {
    expect(readGitHubOidcConfig(undefined, undefined)).toBeUndefined();
    expect(() => readGitHubOidcConfig(audience, undefined)).toThrow(/DIVINA_GITHUB_OIDC/);
    for (const bindings of [
      [{}], [mapping, mapping], [{ ...mapping, scopes: ["admin"] }],
      [{ ...mapping, ref: "refs/pull/*/merge" }], [{ ...mapping, eventName: "pull_request" }],
    ]) expect(() => readGitHubOidcConfig(audience, JSON.stringify(bindings))).toThrow(/DIVINA_GITHUB_OIDC/);
  });
});

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for server tests in CI");
const ignorePoolError = (): void => {};

describe.skipIf(!databaseUrl)("OIDC exchange with PostgreSQL", () => {
  const suffix = randomBytes(6).toString("hex");
  const database = `divina_oidc_${suffix}`;
  const role = `divina_oidc_app_${suffix}`;
  const route = "/v1/orgs/example/projects/app/auth/github-oidc";
  const logs: string[] = [];
  let control: Pool;
  let owner: Pool;
  let runtime: Pool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let projectId: string;

  beforeAll(async () => {
    const ownerUrl = new URL(databaseUrl!);
    control = new Pool({ connectionString: ownerUrl.href });
    control.on("error", ignorePoolError);
    const password = randomBytes(32).toString("hex");
    await control.query(`create database ${database}`);
    await control.query(`create role ${role} login password '${password}'`);
    ownerUrl.pathname = `/${database}`;
    owner = new Pool({ connectionString: ownerUrl.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await installRuntimeGrants(owner, role);
    const project = await bootstrap(owner, "example", "app", ["admin"]);
    await bootstrap(owner, "example", "other", ["admin"]);
    await bootstrap(owner, "another", "app", ["admin"]);
    projectId = project.projectId;
    const runtimeUrl = new URL(ownerUrl);
    runtimeUrl.username = role;
    runtimeUrl.password = password;
    runtime = new Pool({ connectionString: runtimeUrl.href });
    runtime.on("error", ignorePoolError);
    const config = readGitHubOidcConfig(audience, JSON.stringify([{
      ...mapping, orgId: project.orgId, projectId,
    }]))!;
    app = await buildServer(runtime, {
      logger: { level: "trace", stream: { write: (line: string) => logs.push(line) } },
      githubOidc: { config, fetcher: async () => Response.json(jwks) },
    });
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await runtime?.end();
    await owner?.end();
    await control?.query(`drop database if exists ${database} with (force)`);
    await control?.query(`drop role if exists ${role}`);
    await control?.end();
  }, 30_000);

  it("mints a five-minute bearer usable only for the allowed project and scopes", async () => {
    const jwt = await assertion();
    const res = await app.inject({ method: "POST", url: route, headers: { authorization: `Bearer ${jwt}` } });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { token, expiresAt } = res.json<{ token: string; expiresAt: string }>();
    const ttl = Date.parse(expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(290_000);
    expect(ttl).toBeLessThanOrEqual(300_000);
    const id = token.split(".")[0]!.slice(4);
    const stored = await owner.query("select kind, token_hash, scopes, project_ids from api_tokens where id = $1", [id]);
    expect(stored.rows).toEqual([{ kind: "ci", token_hash: sha256(token), scopes: mapping.scopes, project_ids: [projectId] }]);
    const headers = { authorization: `Bearer ${token}` };
    expect((await app.inject({ url: "/v1/orgs/example/projects/app/promises", headers })).statusCode).toBe(200);
    for (const url of ["/v1/orgs/example/projects/other/promises", "/v1/orgs/another/projects/app/promises", "/v1/orgs/example/tokens"]) {
      expect((await app.inject({ url, headers })).statusCode, url).toBe(403);
    }
    await owner.query("update api_tokens set expires_at = statement_timestamp() where id = $1", [id]);
    expect((await app.inject({ url: "/v1/orgs/example/projects/app/promises", headers })).statusCode).toBe(401);
    expect(logs.join("")).not.toContain(jwt);
    expect(logs.join("")).not.toContain(token);
  });

  it("denies a valid assertion on another project or tenant's exchange endpoint", async () => {
    const headers = { authorization: `Bearer ${await assertion()}` };
    for (const url of [route.replace("/app/", "/other/"), route.replace("/example/", "/another/")]) {
      const res = await app.inject({ method: "POST", url, headers });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: "oidc_mapping_forbidden" });
    }
  });

  it("leaves the exchange route disabled unless configured", async () => {
    const disabled = await buildServer(runtime, { logger: false });
    try {
      expect((await disabled.inject({ method: "POST", url: route })).statusCode).toBe(404);
    } finally {
      await disabled.close();
    }
  });
});
