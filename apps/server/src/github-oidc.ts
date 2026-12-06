import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { Pool } from "pg";
import { sha256, type Scope } from "./auth.js";
import { setTenant, transaction } from "./db.js";
import { Problem } from "./problem.js";
import { ORG_SLUG, PROJECT_SLUG } from "./validation.js";

const issuer = "https://token.actions.githubusercontent.com";
const allowedScopes: readonly Scope[] = ["promises:read", "findings:write", "findings:read", "impact:read"];
const allowedEvents = ["pull_request_target", "schedule", "workflow_dispatch", "push"];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const assertionPattern = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;

interface Mapping {
  repository: string;
  repositoryId: string;
  ref: string;
  workflowRef: string;
  eventName: string;
  orgId: string;
  projectId: string;
  scopes: Scope[];
}

export interface GitHubOidcConfig {
  audience: string;
  mappings: Mapping[];
}

function invalidConfig(): never {
  throw new Error("Set DIVINA_GITHUB_OIDC_AUDIENCE and valid DIVINA_GITHUB_OIDC_MAPPINGS together");
}

export function readGitHubOidcConfig(
  audience: string | undefined, mappingsJson: string | undefined,
): GitHubOidcConfig | undefined {
  if (audience === undefined && mappingsJson === undefined) return;
  if (!audience || !/^[!-~]{1,255}$/.test(audience) || !mappingsJson) invalidConfig();
  let mappings: unknown;
  try {
    mappings = JSON.parse(mappingsJson);
  } catch {
    invalidConfig();
  }
  if (!Array.isArray(mappings) || mappings.length === 0) invalidConfig();
  const identities = new Set<string>();
  for (const mapping of mappings as Mapping[]) {
    if (!mapping || typeof mapping.repository !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(mapping.repository)
      || typeof mapping.repositoryId !== "string" || !/^[1-9][0-9]*$/.test(mapping.repositoryId)
      || typeof mapping.ref !== "string" || !/^refs\/heads\/[^\s*?\[\\]+$/.test(mapping.ref)
      || typeof mapping.workflowRef !== "string"
      || !mapping.workflowRef.startsWith(`${mapping.repository}/.github/workflows/`)
      || !mapping.workflowRef.endsWith(`@${mapping.ref}`)
      || !/^[\w.-]+\.ya?ml$/.test(mapping.workflowRef.slice(
        `${mapping.repository}/.github/workflows/`.length, -(mapping.ref.length + 1),
      ))
      || !allowedEvents.includes(mapping.eventName)
      || typeof mapping.orgId !== "string" || !uuid.test(mapping.orgId)
      || typeof mapping.projectId !== "string" || !uuid.test(mapping.projectId)
      || !Array.isArray(mapping.scopes) || !mapping.scopes.includes("promises:read")
      || mapping.scopes.some((scope) => !allowedScopes.includes(scope))) invalidConfig();
    const identity = JSON.stringify([mapping.repositoryId, mapping.repository, mapping.ref, mapping.workflowRef, mapping.eventName]);
    if (identities.has(identity)) invalidConfig();
    identities.add(identity);
  }
  return { audience, mappings };
}

export function githubOidcVerifier(config: GitHubOidcConfig, fetcher?: typeof fetch) {
  const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`), { [customFetch]: fetcher });
  return async (assertion: string): Promise<Mapping> => {
    const { payload } = await jwtVerify(assertion, keys, {
      issuer,
      audience: config.audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat"],
      maxTokenAge: "5m",
    }).catch(() => {
      throw new Problem(401, "invalid_oidc_token", "Invalid or expired GitHub OIDC token", { "www-authenticate": "Bearer" });
    });
    const mapping = config.mappings.find((candidate) =>
      payload.repository === candidate.repository && payload.repository_id === candidate.repositoryId
      && payload.ref === candidate.ref && payload.workflow_ref === candidate.workflowRef
      && payload.event_name === candidate.eventName
      && (payload.job_workflow_ref === undefined || payload.job_workflow_ref === candidate.workflowRef));
    if (!mapping) throw new Problem(403, "oidc_mapping_forbidden", "GitHub workflow is not mapped to this project");
    return mapping;
  };
}

export function registerGitHubOidc(
  app: FastifyInstance, pool: Pool, config: GitHubOidcConfig, fetcher?: typeof fetch,
): void {
  const verify = githubOidcVerifier(config, fetcher);
  app.post<{ Params: { org: string; project: string } }>(
    "/v1/orgs/:org/projects/:project/auth/github-oidc",
    async (request, reply) => {
      const { org, project } = request.params;
      const header = request.headers.authorization;
      const assertion = header && header.length <= 8_192 ? assertionPattern.exec(header)?.[1] : undefined;
      if (!assertion) {
        throw new Problem(401, "invalid_oidc_token", "A GitHub OIDC bearer token is required", { "www-authenticate": "Bearer" });
      }
      if (!ORG_SLUG.test(org) || !PROJECT_SLUG.test(project)) {
        throw new Problem(400, "invalid_request", "Invalid organization or project slug");
      }
      const mapping = await verify(assertion);
      const { orgId, projectId } = mapping;
      const id = randomUUID();
      const token = `dvn_${id}.${orgId.toLowerCase()}.${randomBytes(32).toString("base64url")}`;
      const expiresAt = await transaction(pool, async (client) => {
        await setTenant(client, orgId);
        const found = await client.query(`
          select 1 from projects p join orgs o on o.id = p.org_id
          where o.id = $1 and p.id = $2 and o.slug = $3 and p.slug = $4`, [orgId, projectId, org, project]);
        if (!found.rowCount) {
          throw new Problem(403, "oidc_mapping_forbidden", "GitHub workflow is not mapped to this project");
        }
        const { rows: [row] } = await client.query<{ expires_at: Date }>(`
          insert into api_tokens (id, org_id, name, kind, prefix, token_hash, scopes, project_ids, expires_at)
          values ($1, $2, $3, 'ci', $4, $5, $6, $7, statement_timestamp() + interval '5 minutes')
          returning expires_at`, [id, orgId, "GitHub Actions OIDC", token.slice(0, 12), sha256(token), mapping.scopes, [projectId]]);
        return row!.expires_at.toISOString();
      });
      request.log.info({ requestId: request.id, event: "token.github_oidc", repositoryId: mapping.repositoryId, tokenId: id }, "audit");
      return reply.code(201).header("cache-control", "no-store").send({ token, expiresAt });
    },
  );
}
