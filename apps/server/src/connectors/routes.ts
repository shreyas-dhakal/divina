import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { idempotent } from "../accounts.js";
import { setAuditActor } from "../audit.js";
import { TokenLimiter } from "../auth.js";
import { databaseCode } from "../db.js";
import { invalid, Problem } from "../problem.js";
import type { WithProject } from "../server.js";
import { openCredentials, sealCredentials } from "./credentials.js";
import { getConnector, listConnectorTypes } from "./registry.js";
import { startConnectorSync, type SyncServices } from "./sync.js";
import { ConnectorConfigError, ConnectorError, type ConnectorCredentials } from "./types.js";

export interface ConnectorRouteOptions {
  /** Injected for tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Overrides DIVINA_CONNECTOR_ENCRYPTION_KEY. `null` means "no key configured". */
  encryptionKey?: Buffer | null;
  checkTimeoutMs?: number;
  checksPerMinute?: number;
  /** Injectable connector lookup and run bounds for tests. */
  sync?: Pick<SyncServices, "getConnector" | "maxPages" | "maxItems" | "timeoutMs">;
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const MAX_SECRET = 4096;
const MAX_LISTED = 200;

interface ConnectorRow {
  id: string;
  connector_type: string;
  name: string;
  config: unknown;
  enabled: boolean;
  last_sync_at: Date | null;
  last_status: string | null;
  last_error_code: string | null;
  created_at: Date;
}

// Deliberately omits credentials_sealed: this list is the only thing responses are built from.
const columns = `id, connector_type, name, config, enabled, last_sync_at, last_status, last_error_code, created_at`;

function view(row: ConnectorRow) {
  return {
    id: row.id,
    type: row.connector_type,
    kind: getConnector(row.connector_type)?.kind ?? null,
    name: row.name,
    config: row.config,
    enabled: row.enabled,
    lastSyncAt: row.last_sync_at?.toISOString() ?? null,
    lastStatus: row.last_status,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at.toISOString(),
  };
}

function object(input: unknown, what: string, fields: string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) invalid(`${what} must be a JSON object`);
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!fields.includes(key)) invalid(`Unknown field "${key}" in ${what}`);
  return record;
}

function readName(input: unknown): string {
  const name = typeof input === "string" ? input.trim() : "";
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) invalid("name must be 1 to 80 printable characters");
  return name;
}

function secret(input: unknown, field: string): string {
  if (typeof input !== "string" || !input || input.length > MAX_SECRET) {
    invalid(`${field} must be a non-empty string of at most ${MAX_SECRET} characters`);
  }
  return input;
}

function readCredentials(input: unknown): ConnectorCredentials {
  const body = object(input, "credentials", ["token", "extra"]);
  const token = secret(body.token, "credentials.token");
  if (body.extra === undefined) return { token };
  if (typeof body.extra !== "object" || body.extra === null || Array.isArray(body.extra)) {
    invalid("credentials.extra must be a JSON object");
  }
  const entries = Object.entries(body.extra);
  if (entries.length > 20) invalid("credentials.extra supports up to 20 entries");
  return { token, extra: Object.fromEntries(entries.map(([key, value]) => {
    if (Object.hasOwn(Object.prototype, key)) invalid("credentials.extra has a reserved key");
    return [key, secret(value, `credentials.extra.${key}`)];
  })) };
}

function readConfig(input: unknown, type: string): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) invalid("config must be a JSON object");
  try {
    getConnector(type)!.validateConfig(input);
  } catch (error) {
    if (error instanceof ConnectorConfigError) invalid(error.message);
    throw error;
  }
  return input;
}

export function registerConnectorRoutes(app: FastifyInstance, base: string, withProjectBase: WithProject, sync: SyncServices,
  options: ConnectorRouteOptions = {}): void {
  // Connectors hold credentials, so they are operator routes: an admin session, or (for automation) an admin token.
  const withProject: WithProject = (request, scopes, work, readOnly) =>
    withProjectBase(request, scopes, work, readOnly, { human: ["admin"], token: true });
  const route = `${base}/connectors`;
  type Params = { org: string; project: string; id?: string };
  const key = sync.encryptionKey;
  const timeoutMs = options.checkTimeoutMs ?? 15_000;
  const checkLimiter = new TokenLimiter(options.checksPerMinute ?? 20, 60_000, "Connector check rate limit exceeded", 10_000);
  const timer = setInterval(() => checkLimiter.sweep(), 60_000).unref();
  const shutdown = new AbortController();
  const running = new Set<Promise<unknown>>();
  app.addHook("preClose", async () => {
    clearInterval(timer);
    shutdown.abort();
  });
  app.addHook("onClose", async () => { await Promise.all(running); });

  const requireKey = (): Buffer => {
    if (!key) {
      throw new Problem(503, "connector_encryption_unavailable",
        "Connector credential encryption is not configured on this server");
    }
    return key;
  };
  const id = (request: { params: Params }): string => {
    const value = request.params.id!;
    if (!UUID.test(value)) invalid("id must be a connector id");
    return value;
  };
  const notFound = () => new Problem(404, "connector_not_found", "Connector not found");
  const duplicate = (error: unknown) => {
    if (databaseCode(error) === "23505") {
      throw new Problem(409, "connector_name_conflict", "A connector with this name already exists in the project");
    }
    throw error;
  };
  const actor = (client: PoolClient, token: { actor: string }) => setAuditActor(client, token.actor);

  app.get<{ Params: Params }>(`${route}/connector-types`, async (request, reply) => {
    await withProject(request, ["admin"], async () => undefined);
    return reply.header("cache-control", "no-store").send({ items: listConnectorTypes() });
  });

  app.post<{ Params: Params }>(route, async (request, reply) => {
    const body = await withProject(request, ["admin"], async (client, token, project) => {
      const input = object(request.body, "Body", ["type", "name", "config", "credentials"]);
      if (typeof input.type !== "string" || !getConnector(input.type)) {
        invalid(`type must be one of: ${listConnectorTypes().map((t) => t.id).join(", ")}`);
      }
      const type = input.type;
      const name = readName(input.name);
      const config = readConfig(input.config, type);
      const credentials = readCredentials(input.credentials);
      const sealingKey = requireKey();
      return idempotent(client, token, request, `connectors.create:${project}`, JSON.stringify(input), async () => {
        const connectorId = randomUUID();
        await actor(client, token);
        try {
          const { rows: [row] } = await client.query<ConnectorRow>(
            `insert into connectors (id, org_id, project_id, connector_type, name, config, credentials_sealed, created_by)
             values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) returning ${columns}`,
            [connectorId, token.org_id, project, type, name, JSON.stringify(config),
              sealCredentials(sealingKey, token.org_id, project, connectorId, credentials),
              token.actor.startsWith("token:") ? token.id : null]);
          return view(row!);
        } catch (error) {
          return duplicate(error);
        }
      });
    });
    return reply.code(201).header("cache-control", "no-store")
      .header("location", `${request.url.split("?")[0]!.replace(/\/$/, "")}/${body.id}`).send(body);
  });

  app.get<{ Params: Params }>(route, async (request, reply) => {
    const items = await withProject(request, ["admin"], async (client, token, project) => (await client.query<ConnectorRow>(
      `select ${columns} from connectors where org_id = $1 and project_id = $2 order by created_at, id limit ${MAX_LISTED}`,
      [token.org_id, project])).rows.map(view));
    return reply.header("cache-control", "no-store").send({ items });
  });

  app.get<{ Params: Params }>(`${route}/:id`, async (request, reply) => {
    const found = await withProject(request, ["admin"], async (client, token, project) => {
      const { rows: [row] } = await client.query<ConnectorRow>(
        `select ${columns} from connectors where org_id = $1 and project_id = $2 and id = $3`,
        [token.org_id, project, id(request)]);
      if (!row) throw notFound();
      return view(row);
    });
    return reply.header("cache-control", "no-store").send(found);
  });

  app.patch<{ Params: Params }>(`${route}/:id`, async (request, reply) => {
    const updated = await withProject(request, ["admin"], async (client, token, project) => {
      const connectorId = id(request);
      const input = object(request.body, "Body", ["name", "config", "enabled", "credentials"]);
      if (!Object.keys(input).length) invalid("Provide at least one field to update");
      if (input.enabled !== undefined && typeof input.enabled !== "boolean") invalid("enabled must be a boolean");
      const credentials = input.credentials === undefined ? undefined : readCredentials(input.credentials);
      const sealingKey = credentials ? requireKey() : undefined;
      const { rows: [current] } = await client.query<{ connector_type: string }>(
        "select connector_type from connectors where org_id = $1 and project_id = $2 and id = $3 for update",
        [token.org_id, project, connectorId]);
      if (!current) throw notFound();
      if (input.config !== undefined && !getConnector(current.connector_type)) {
        throw new Problem(409, "connector_type_unavailable", "This connector type is no longer available");
      }
      const config = input.config === undefined ? null : JSON.stringify(readConfig(input.config, current.connector_type));
      await actor(client, token);
      try {
        const { rows: [row] } = await client.query<ConnectorRow>(
          `update connectors set name = coalesce($4, name), config = coalesce($5::jsonb, config),
             enabled = coalesce($6, enabled), credentials_sealed = coalesce($7, credentials_sealed),
             sync_cursor = case when $5 is null or $5::jsonb = config then sync_cursor end,
             sync_started_at = case when $5 is null or $5::jsonb = config then sync_started_at end,
             sync_page_size = case when $5 is null or $5::jsonb = config then sync_page_size end,
             last_sync_at = case when $5 is null or $5::jsonb = config then last_sync_at end,
             updated_at = statement_timestamp()
           where org_id = $1 and project_id = $2 and id = $3 returning ${columns}`,
          [token.org_id, project, connectorId, input.name === undefined ? null : readName(input.name), config,
            input.enabled ?? null,
            credentials && sealingKey ? sealCredentials(sealingKey, token.org_id, project, connectorId, credentials) : null]);
        return view(row!);
      } catch (error) {
        return duplicate(error);
      }
    });
    return reply.header("cache-control", "no-store").send(updated);
  });

  app.delete<{ Params: Params }>(`${route}/:id`, async (request, reply) => {
    await withProject(request, ["admin"], async (client, token, project) => {
      await actor(client, token);
      const { rowCount } = await client.query(
        "delete from connectors where org_id = $1 and project_id = $2 and id = $3",
        [token.org_id, project, id(request)]);
      if (!rowCount) throw notFound();
    });
    return reply.code(204).header("cache-control", "no-store").send();
  });

  app.post<{ Params: Params }>(`${route}/:id/sync`, async (request, reply) => {
    const connectorId = id(request);
    const scope = await withProject(request, ["admin"], async (client, token, project) => {
      const { rows: [row] } = await client.query<{ enabled: boolean }>(
        "select enabled from connectors where org_id = $1 and project_id = $2 and id = $3",
        [token.org_id, project, connectorId]);
      if (!row) throw notFound();
      if (!row.enabled) throw new Problem(409, "connector_disabled", "Connector is disabled");
      requireKey();
      return { org: token.org_id, project, actor: `token:${token.id}` };
    }, true);
    const started = await startConnectorSync({ ...sync, ...scope, signal: shutdown.signal }, connectorId, "manual");
    reply.header("cache-control", "no-store");
    if ("skipped" in started) {
      if (started.skipped === "disabled") throw new Problem(409, "connector_disabled", "Connector is disabled");
      return reply.send(started);
    }
    const completion = started.completion.catch(() => {
      request.log.error({ runId: started.run.id }, "could not record connector sync outcome");
    }).finally(() => running.delete(completion));
    running.add(completion);
    return reply.code(202).send({ run: started.run });
  });

  app.post<{ Params: Params }>(`${route}/:id/check`, async (request, reply) => {
    const connectorId = id(request);
    // Read and decrypt in one short transaction; the upstream call must not hold a database transaction.
    const prepared = await withProject(request, ["admin"], async (client, token, project) => {
      checkLimiter.check(token.id);
      const { rows: [row] } = await client.query<{ connector_type: string; config: unknown; credentials_sealed: Buffer }>(
        `select connector_type, config, credentials_sealed from connectors
         where org_id = $1 and project_id = $2 and id = $3`, [token.org_id, project, connectorId]);
      if (!row) throw notFound();
      const credentials = openCredentials(requireKey(), token.org_id, project, connectorId, row.credentials_sealed);
      if (!credentials) {
        throw new Problem(409, "credentials_unreadable", "Stored credentials cannot be opened; rotate them");
      }
      return { type: row.connector_type, config: row.config, credentials, actor: token.id };
    }, true);

    const result = await runCheck(prepared);
    await withProject(request, ["admin"], async (client, token) => {
      await client.query("select audit_connector_checked($1, $2, $3, $4)",
        [connectorId, `token:${token.id}`, result.ok, result.ok ? null : result.code]);
    });
    return reply.header("cache-control", "no-store").send(result);
  });

  async function runCheck(input: { type: string; config: unknown; credentials: ConnectorCredentials }):
    Promise<{ ok: true } | { ok: false; code: string }> {
    const connector = getConnector(input.type);
    if (!connector) return { ok: false, code: "unsupported_type" };
    try {
      const config: unknown = connector.validateConfig(input.config);
      await connector.check(config, {
        fetch: options.fetch ?? ((...args) => globalThis.fetch(...args)),
        credentials: input.credentials,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { ok: true };
    } catch (error) {
      // Only a stable code leaves this function: never the message, which may quote an upstream body.
      if (error instanceof ConnectorError) return { ok: false, code: error.code };
      if (error instanceof ConnectorConfigError) return { ok: false, code: "invalid_config" };
      const name = (error as { name?: string } | null)?.name;
      return { ok: false, code: name === "TimeoutError" || name === "AbortError" ? "aborted" : "upstream_error" };
    }
  }

  app.get<{ Params: Params }>(`${route}/:id/runs`, async (request, reply) => {
    const result = await withProject(request, ["admin"], async (client, token, project) => {
      const connectorId = id(request);
      const query = object(request.query, "query", ["limit", "cursor"]);
      const limitText = query.limit === undefined ? "50" : query.limit;
      if (typeof limitText !== "string" || !/^\d{1,3}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > 200) {
        invalid("limit must be an integer from 1 to 200");
      }
      const limit = Number(limitText);
      let after: string | null = null;
      if (query.cursor !== undefined) {
        if (typeof query.cursor !== "string" || query.cursor.length > 64) invalid("cursor is invalid");
        after = Buffer.from(query.cursor, "base64url").toString("utf8");
        if (!UUID.test(after) || Buffer.from(after).toString("base64url") !== query.cursor) invalid("cursor is invalid");
      }
      const exists = await client.query(
        "select 1 from connectors where org_id = $1 and project_id = $2 and id = $3", [token.org_id, project, connectorId]);
      if (!exists.rowCount) throw notFound();
      const { rows } = await client.query<{
        id: string; started_at: Date; finished_at: Date | null; status: string;
        items_seen: number; items_new: number; error_code: string | null;
      }>(
        `select r.id, r.started_at, r.finished_at, r.status, r.items_seen, r.items_new, r.error_code
         from connector_runs r
         where r.org_id = $1 and r.connector_id = $2
           and ($3::uuid is null or (r.started_at, r.id) < (
             select c.started_at, c.id from connector_runs c where c.org_id = $1 and c.connector_id = $2 and c.id = $3))
         order by r.started_at desc, r.id desc limit $4`,
        [token.org_id, connectorId, after, limit + 1]);
      const items = rows.slice(0, limit).map((r) => ({
        id: r.id, startedAt: r.started_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
        status: r.status, itemsSeen: r.items_seen, itemsNew: r.items_new, errorCode: r.error_code,
      }));
      return { items, nextCursor: rows.length > limit ? Buffer.from(items.at(-1)!.id).toString("base64url") : null };
    }, true);
    return reply.header("cache-control", "no-store").send(result);
  });
}
