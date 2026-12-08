import { randomUUID } from "node:crypto";
import { STATUS_CODES } from "node:http";
import Fastify, { LogController, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import Negotiator from "negotiator";
import type { Pool, PoolClient } from "pg";
import { registerConnectorRoutes, type ConnectorRouteOptions } from "./connectors/routes.js";
import { connectorEncryptionKey } from "./connectors/credentials.js";
import type { SyncServices } from "./connectors/sync.js";
import { registerApprovals } from "./approvals.js";
import { authenticate, recordTokenUse, TokenLimiter, type Access, type Scope, type Token } from "./auth.js";
import { authenticateHuman, setAuditActor } from "./audit.js";
import { assertRuntimeRole, databaseCode, transaction } from "./db.js";
import { registerExceptions } from "./exceptions.js";
import { registerFindings } from "./findings.js";
import { registerGitHubOidc, type GitHubOidcConfig } from "./github-oidc.js";
import { invalid, Problem } from "./problem.js";
import { etag, getPromise, listPromises, projectETag, writePromise } from "./promises.js";
import { registerImports, type ImportOptions } from "./imports.js";
import { registerSessions, type SessionOptions } from "./sessions.js";
import { anchorRevision, anchorRevisionHeader, baseHashHeader, prepareExport, registerSyncRoutes } from "./sync.js";
import { registerTokenRoutes } from "./tokens.js";
import { setSourceReader } from "./source-visibility.js";
import { registerWeeklyReportRoutes } from "./weekly-report-routes.js";
import type { WeeklyReportOptions } from "./weekly-scheduler.js";
import { listQuery, ORG_SLUG, PROJECT_SLUG, readRecord } from "./validation.js";

declare module "fastify" {
  interface FastifyInstance {
    connectorSync: SyncServices;
  }
  interface FastifyContextConfig {
    liveness?: boolean;
  }
}

// F-05: publishing is an operator write, so it needs a human session, never an API token.
const operatorWrite: Access = { human: ["admin", "editor"] };
const projectRoute = "/v1/orgs/:org/projects/:project";
const promiseRoute = `${projectRoute}/promises`;
const securityHeaders = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};
type RouteParams = { org: string; project: string; id?: string };
type RouteRequest = FastifyRequest<{ Params: RouteParams }>;
type OrgRequest = FastifyRequest<{ Params: { org: string } }>;
type RequiredScopes = readonly (Scope | readonly Scope[])[];
export type WithOrg = <T>(
  request: OrgRequest, scopes: RequiredScopes,
  work: (client: PoolClient, token: Token) => Promise<T>, readOnly?: boolean, access?: Access,
) => Promise<T>;
export type WithProject = <T>(
  request: RouteRequest, scopes: RequiredScopes,
  work: (client: PoolClient, token: Token, project: string) => Promise<T>, readOnly?: boolean, access?: Access,
) => Promise<T>;
const bodyErrors: Record<number, [string, string]> = {
  400: ["invalid_request", "Malformed request or JSON body"],
  413: ["body_too_large", "Request body exceeds 64 KiB"],
  415: ["unsupported_media_type", "Request body must use application/json"],
};

function cacheHeaders(reply: FastifyReply, validator: string): void {
  reply.header("etag", validator).header("cache-control", "private, max-age=0, must-revalidate");
}

function fresh(request: FastifyRequest, validator: string): boolean {
  return request.headers["if-none-match"]?.split(",").some((tag) => {
    const value = tag.trim();
    return value === "*" || value.replace(/^W\//, "") === validator;
  }) ?? false;
}

function problemBody(problem: Problem) {
  return {
    type: "about:blank",
    title: STATUS_CODES[problem.status],
    status: problem.status,
    code: problem.code,
    detail: problem.message,
  };
}

export async function buildServer(pool: Pool, options: {
  logger?: FastifyServerOptions["logger"];
  requestsPerMinute?: number;
  preAuthPerAddress?: number;
  preAuthPerOrg?: number;
  trustProxy?: FastifyServerOptions["trustProxy"];
  imports?: ImportOptions;
  sessions?: SessionOptions;
  weeklyReports?: WeeklyReportOptions;
  githubOidc?: { config: GitHubOidcConfig; fetcher?: typeof fetch };
  connectors?: ConnectorRouteOptions;
} = {}) {
  await assertRuntimeRole(pool);
  const { rows: [tokenMetadata] } = await pool.query<{ writable: boolean }>(
    "select has_column_privilege('public.api_tokens', 'last_used_at', 'UPDATE') as writable");
  const addressLimiter = new TokenLimiter(options.preAuthPerAddress ?? 900, 60_000, "Address rate limit exceeded", 50_000);
  const orgLimiter = new TokenLimiter(options.preAuthPerOrg ?? 6_000, 60_000, "Organization rate limit exceeded", 10_000);
  const app = Fastify({
    trustProxy: options.trustProxy ?? (process.env.DIVINA_TRUST_PROXY?.split(",").map((entry) => entry.trim()).filter(Boolean) || false),
    logger: options.logger ?? true,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    bodyLimit: 64 * 1024,
    requestTimeout: 15_000,
    clientErrorHandler(error, socket) {
      if (!socket.writable || error.code === "ECONNRESET") return socket.destroy();
      let problem = new Problem(400, "invalid_request", "Malformed HTTP request");
      if (error.code === "ERR_HTTP_REQUEST_TIMEOUT") {
        problem = new Problem(408, "request_timeout", "Request timed out");
      } else if (error.code === "HPE_HEADER_OVERFLOW") {
        problem = new Problem(431, "header_too_large", "Request headers are too large");
      }
      const body = JSON.stringify(problemBody(problem));
      socket.end([
        `HTTP/1.1 ${problem.status} ${STATUS_CODES[problem.status]}`,
        "Connection: close",
        "Cache-Control: no-store",
        ...Object.entries(securityHeaders).map(([name, value]) => `${name}: ${value}`),
        "Content-Type: application/problem+json",
        `Content-Length: ${Buffer.byteLength(body)}`,
        "\r\n" + body,
      ].join("\r\n"));
    },
    routerOptions: {
      maxParamLength: 400,
      onBadUrl(_path, _request, response) {
        response.writeHead(400, { ...securityHeaders, "content-type": "application/problem+json", "cache-control": "no-store" });
        response.end(JSON.stringify(problemBody(new Problem(400, "invalid_request", "Malformed URL encoding"))));
      },
    },
  });
  app.removeContentTypeParser("text/plain");
  app.addHook("onRequest", async (request, reply) => {
    reply.headers(securityHeaders).header("x-divina-format", "0");
    if (request.protocol === "https") reply.header("strict-transport-security", "max-age=31536000");
    if (request.routeOptions.config.liveness !== true) {
      addressLimiter.check(request.ip);
      const org = (request.params as { org?: string } | undefined)?.org;
      if (org && ORG_SLUG.test(org)) orgLimiter.check(org);
    }
  });
  app.addHook("onResponse", async (request, reply) => {
    const fields = { requestId: request.id, status: reply.statusCode };
    if (reply.statusCode >= 500) app.log.error(fields, "request failed");
    else app.log.info(fields, "request");
  });
  app.setErrorHandler((error, _request, reply) => {
    let problem: Problem;
    if (error instanceof Problem) {
      problem = error;
    } else {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      const known = bodyErrors[status];
      problem = known ? new Problem(status, ...known) : new Problem(500, "internal_error", "Internal server error");
    }
    return reply.headers(problem.headers).header("cache-control", "no-store")
      .code(problem.status).type("application/problem+json").send(problemBody(problem));
  });
  app.setNotFoundHandler(() => {
    throw new Problem(404, "not_found", "Route not found");
  });
  const limiter = new TokenLimiter(options.requestsPerMinute ?? 600);
  const timer = setInterval(() => {
    addressLimiter.sweep();
    orgLimiter.sweep();
    limiter.sweep();
  }, 60_000).unref();
  app.addHook("onClose", async () => clearInterval(timer));

  const withOrg: WithOrg = async (
    request, scopes, work,
    readOnly = request.method === "GET" || request.method === "HEAD",
    access,
  ) => {
    const { result, token } = await transaction(pool, async (client) => {
      const session = /^Bearer dvs_/i.test(request.headers.authorization ?? "");
      // Operator routes (`access`) take a human session; a token is refused unless the route
      // also lists a machine path. Read routes accept a session too, for the web catalogue.
      if (session || (access && !access.token)) {
        const principal = await authenticateSession(client, request, access, scopes);
        return { result: await work(client, principal), token: undefined };
      }
      const token = await authenticate(client, request.headers.authorization);
      limiter.check(token.id);
      if (scopes.some((scope) => typeof scope === "string"
        ? !token.scopes.includes(scope)
        : !scope.some((option) => token.scopes.includes(option)))) {
        throw new Problem(403, "insufficient_scope", "Bearer token lacks the required scope");
      }
      const { org } = request.params;
      if (!ORG_SLUG.test(org)) invalid("org must be a valid organization slug");
      const orgRow = await client.query("select id from orgs where id = $1 and slug = $2", [token.org_id, org]);
      if (!orgRow.rowCount) throw new Problem(403, "tenant_forbidden", "Bearer token cannot access this organization");
      await setSourceReader(client, `token:${token.id}`);
      return { result: await work(client, token), token };
    }, readOnly);
    if (token && tokenMetadata?.writable && token.useDue) {
      await transaction(pool, (client) => recordTokenUse(client, token)).catch((error: unknown) => {
        app.log.warn({ requestId: request.id, code: databaseCode(error) }, "could not record token usage");
      });
    }
    return result;
  };

  // A session is a person, not a credential with scopes: it may read promises, and operator
  // routes decide by role. It never satisfies a machine scope (findings, sync, approvals).
  const SESSION_READS: readonly Scope[] = ["promises:read", "findings:read"];
  async function authenticateSession(
    client: PoolClient, request: OrgRequest, access: Access | undefined, scopes: RequiredScopes,
  ): Promise<Token> {
    const human = await authenticateHuman(client, request, request.params.org, limiter);
    if (access) {
      if (!access.human.includes(human.role)) {
        throw new Problem(403, "insufficient_role", `This route needs a session with role ${access.human.join(" or ")}`);
      }
    } else if (scopes.some((scope) => typeof scope !== "string" || !SESSION_READS.includes(scope))) {
      throw new Problem(403, "token_required", "This route is for API tokens, not human sessions");
    }
    await setAuditActor(client, `user:${human.userId}`);
    return {
      org_id: human.orgId, id: human.userId, scopes: access ? [] : [...SESSION_READS], project_ids: null,
      actor: `user:${human.userId}`,
    };
  }

  const withProject: WithProject = (request, scopes, work, readOnly, access) => {
    return withOrg(request, scopes, async (client, token) => {
      const { project, id } = request.params;
      if (!PROJECT_SLUG.test(project)) invalid("project must be a valid project slug");
      if (id !== undefined && !PROJECT_SLUG.test(id)) invalid("id must be a valid resource identifier");
      const found = await client.query<{ id: string }>(
        "select id from projects where org_id = $1 and slug = $2", [token.org_id, project],
      );
      const projectId = found.rows[0]?.id;
      if (token.project_ids && (!projectId || !token.project_ids.includes(projectId))) {
        throw new Problem(403, "project_forbidden", "Bearer token cannot access this project");
      }
      if (!projectId) throw new Problem(404, "project_not_found", "Project not found");
      return work(client, token, projectId);
    }, readOnly, access);
  };

  app.get("/healthz", { config: { liveness: true } }, async () => {
    try {
      await pool.query("select 1");
    } catch {
      throw new Problem(503, "database_unavailable", "Database unavailable");
    }
    return { status: "ok" };
  });

  app.get<{ Params: RouteParams }>(promiseRoute, async (request, reply) => {
    const result = await withProject(request, ["promises:read"], async (client, _token, project) => {
      const { filters, limit, after } = listQuery(request.query);
      const validator = await projectETag(client, project, filters, limit);
      if (fresh(request, validator)) return { validator };
      const records = await listPromises(client, project, filters, after, limit + 1);
      const items = records.slice(0, limit);
      const nextCursor = records.length > limit ? Buffer.from(items.at(-1)!.id).toString("base64url") : null;
      return { validator, body: { items, nextCursor } };
    });
    cacheHeaders(reply, result.validator);
    return result.body ?? reply.code(304).send();
  });

  app.get<{ Params: RouteParams }>(`${promiseRoute}/:id`, async (request, reply) => {
    const { body, revision } = await withProject(request, ["promises:read"], async (client, _token, project) => ({
      body: await getPromise(client, project, request.params.id!),
      revision: await anchorRevision(client, project, request.params.id!),
    }));
    const validator = etag(JSON.stringify(body));
    cacheHeaders(reply, validator);
    reply.header(anchorRevisionHeader, revision);
    return fresh(request, validator) ? reply.code(304).send() : body;
  });

  app.get<{ Params: RouteParams }>(`${projectRoute}/export`, async (request, reply) => {
    const type = new Negotiator(request).mediaType(["application/json", "text/markdown"]);
    const result = await withProject(request, ["promises:read"], async (client, token, project) => {
      if (!type) throw new Problem(406, "not_acceptable", "Export supports application/json and text/markdown");
      const items = await listPromises(client, project);
      const { baseHash, markdown, remember } = prepareExport(project, items);
      const body = type === "text/markdown" ? markdown() : JSON.stringify({ items });
      const validator = etag(body);
      if (type === "text/markdown" && !fresh(request, validator)) await remember(client, token);
      return { body, type, baseHash, validator };
    }, type !== "text/markdown");
    cacheHeaders(reply, result.validator);
    reply.header("vary", "accept").header(baseHashHeader, result.baseHash);
    if (fresh(request, result.validator)) return reply.code(304).send();
    return reply.type(`${result.type}; charset=utf-8`).send(result.body);
  });

  app.post<{ Params: RouteParams }>(promiseRoute, async (request, reply) => {
    const body = await withProject(request, [], (client, token, project) => {
      const record = readRecord(request.body);
      const key = request.headers["idempotency-key"];
      if (key !== undefined && (typeof key !== "string" || !/^[!-~]{1,128}$/.test(key))) {
        invalid("Idempotency-Key must have 1 to 128 visible ASCII characters");
      }
      return writePromise(client, token, project, record, true, key);
    }, undefined, operatorWrite);
    return reply.code(201).header("cache-control", "no-store")
      .header("location", `/v1/orgs/${request.params.org}/projects/${request.params.project}/promises/${body.id}`)
      .send(body);
  });

  app.put<{ Params: RouteParams }>(`${promiseRoute}/:id`, async (request, reply) => {
    const body = await withProject(request, [], (client, token, project) => {
      const record = readRecord(request.body);
      if (record.id !== request.params.id) invalid("body id must match the promise id in the path");
      return writePromise(client, token, project, record, false);
    }, undefined, operatorWrite);
    return reply.header("cache-control", "no-store").send(body);
  });

  app.register((routes) => registerSyncRoutes(routes, projectRoute, withProject));
  app.register((routes) => registerFindings(routes, projectRoute, withOrg, withProject));
  app.register((routes) => registerApprovals(routes, pool, limiter, withOrg));
  registerExceptions(app, projectRoute, withProject);
  const imports = registerImports(app, pool, limiter, withProject, options.imports);
  const key = options.connectors?.encryptionKey;
  const connectorSync: SyncServices = { pool, imports, ...options.connectors?.sync };
  const encryptionKey = key === undefined ? connectorEncryptionKey() : key;
  if (encryptionKey) connectorSync.encryptionKey = encryptionKey;
  if (options.connectors?.fetch) connectorSync.fetch = options.connectors.fetch;
  app.decorate("connectorSync", connectorSync);
  registerConnectorRoutes(app, projectRoute, withProject, connectorSync, options.connectors);
  registerTokenRoutes(app, pool, limiter);
  registerSessions(app, pool, limiter, options.sessions);
  registerWeeklyReportRoutes(app, pool, limiter, projectRoute, options.weeklyReports);
  if (options.githubOidc) registerGitHubOidc(app, pool, options.githubOidc.config, options.githubOidc.fetcher);

  return app;
}
