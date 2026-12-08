import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ModelClient } from "@getdivina/importers";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrap, issueToken } from "../src/bootstrap.js";
import { sealCredentials } from "../src/connectors/credentials.js";
import { connectorSyncSchedule, startConnectorScheduler, syncDueConnectors } from "../src/connectors/scheduler.js";
import { runSync } from "../src/connectors/sync.js";
import {
  ConnectorError, type AnyConnector, type ConnectorAccount, type ConnectorDocument, type ConnectorTicket,
  type ConnectorContext, type ListOptions,
} from "../src/connectors/types.js";
import { setTenant, transaction } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { buildServer } from "../src/server.js";
import { installRuntimeGrants } from "./runtime-grants.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for server tests in CI");
const ignorePoolError = (): void => {};

it("starts the scheduler only with a positive interval and defaults to two workers", () => {
  for (const raw of [undefined, "0", "1.5", "-1", "invalid"]) {
    expect(connectorSyncSchedule({ DIVINA_CONNECTOR_SYNC_INTERVAL_MINUTES: raw })).toBeUndefined();
  }
  expect(connectorSyncSchedule({ DIVINA_CONNECTOR_SYNC_INTERVAL_MINUTES: "5", DIVINA_CONNECTOR_SYNC_CONCURRENCY: "0" }))
    .toEqual({ intervalMinutes: 5, concurrency: 2 });
  expect(connectorSyncSchedule({ DIVINA_CONNECTOR_SYNC_INTERVAL_MINUTES: "5", DIVINA_CONNECTOR_SYNC_CONCURRENCY: "3" }))
    .toEqual({ intervalMinutes: 5, concurrency: 3 });
});

const secret = "sync-token-" + randomUUID();
const extra = "sync-extra-" + randomUUID();
const quote = "Annual customers receive a refund within 30 days.";
const doc = (text: string): ConnectorDocument => ({
  externalId: "doc-1", title: "Policy", text, mimeType: "text/plain", updatedAt: "2026-01-01T12:00:00Z",
  contentHash: createHash("sha256").update(text).digest("hex"),
});
const ticket = (externalId: string, fields: Partial<ConnectorTicket> = {}): ConnectorTicket => ({
  externalId, subject: "Email 用户@例子.公司", body: "Call +61 (0) 412 345 678 then use 123456789012 " + "😀".repeat(2500),
  createdAt: "2026-01-01T12:00:00Z", tags: ["billing"], requesterRef: "req-1", ...fields,
});

describe.skipIf(!databaseUrl)("connector sync with PostgreSQL", () => {
  const suffix = randomBytes(6).toString("hex");
  const database = `divina_sync_conn_${suffix}`;
  const role = database + "_app";
  const key = randomBytes(32);
  const logs: string[] = [];
  const logger = { level: "trace", stream: { write: (line: string) => logs.push(line) } };
  let control: Pool;
  let owner: Pool;
  let pool: Pool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let noModel: Awaited<ReturnType<typeof buildServer>>;
  let tenant: Awaited<ReturnType<typeof bootstrap>>;
  let other: Awaited<ReturnType<typeof bootstrap>>;
  let reader: string;
  let orgAdmin: string;

  const model: ModelClient = {
    id: "test-restricted", allowRestricted: true,
    async complete<T>(): Promise<T> {
      return { candidates: [{
        quote, promise: "Annual customers can get a refund within 30 days", severity: "review",
        value: [], scope: [], confidence: 0.9, rationale: "Measured refund window",
      }], unconverted: [] } as T;
    },
  };
  const inputs = new Map<string, AnyConnector["list"]>();
  const kinds = { stripe: "accounts", notion: "documents", freshdesk: "tickets" } as const;
  type Type = keyof typeof kinds;
  const getConnector = (id: string): AnyConnector | undefined => {
    if (!(id in kinds)) return;
    return {
      id, kind: kinds[id as Type], displayName: id, validateConfig: (c: unknown) => c,
      async check() {},
      list(config: { fixture: string }, ctx: ConnectorContext, options?: ListOptions) {
        expect(ctx.credentials).toEqual({ token: secret, extra: { extra } });
        return inputs.get(config.fixture)!(config, ctx, options);
      },
    };
  };

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    control = new Pool({ connectionString: url.href });
    control.on("error", ignorePoolError);
    const password = randomBytes(32).toString("hex");
    await control.query(`create database ${database}`);
    await control.query(`create role ${role} login password '${password}'`);
    url.pathname = database;
    owner = new Pool({ connectionString: url.href });
    owner.on("error", ignorePoolError);
    await migrate(owner);
    await installRuntimeGrants(owner, role);
    url.username = role;
    url.password = password;
    pool = new Pool({ connectionString: url.href, max: 5 });
    pool.on("error", ignorePoolError);
    tenant = await bootstrap(owner, "acme", "web", ["admin"]);
    other = await bootstrap(owner, "other", "web", ["admin"]);
    reader = await issueToken(owner, tenant.orgId, tenant.projectId, ["promises:read"]);
    orgAdmin = await issueToken(owner, tenant.orgId, null, ["admin"]);
    await owner.query("insert into projects (org_id, slug) values ($1, 'mobile')", [tenant.orgId]);
    const connectors = { encryptionKey: key, sync: { getConnector } };
    app = await buildServer(pool, { logger, connectors, imports: { extraction: "on", modelClient: model } });
    await app.ready();
    noModel = await buildServer(pool, { logger, connectors, imports: { extraction: "on" } });
  });

  afterAll(async () => {
    await app?.close();
    await noModel?.close();
    await pool?.end();
    await owner?.end();
    await control?.query(`drop database if exists ${database} with (force)`);
    await control?.query(`drop role if exists ${role}`);
    await control?.end();
  });

  beforeEach(async () => {
    inputs.clear();
    await owner.query("delete from connectors");
  });

  async function seed(type: Type, list: AnyConnector["list"], opts: {
    enabled?: boolean; lastSync?: Date; tenant?: typeof tenant;
  } = {}) {
    const id = randomUUID();
    const { orgId, projectId } = opts.tenant ?? tenant;
    inputs.set(id, list);
    await owner.query(`insert into connectors
      (id, org_id, project_id, name, connector_type, config, credentials_sealed, enabled, last_sync_at)
      values ($1::uuid, $2, $3, $1::uuid::text, $4, $5::jsonb, $6, $7, $8)`,
    [id, orgId, projectId, type, JSON.stringify({ fixture: id }),
      sealCredentials(key, orgId, projectId, id, { token: secret, extra: { extra } }), opts.enabled ?? true, opts.lastSync ?? null]);
    return id;
  }

  const deps = (services = app.connectorSync) => ({ ...services, org: tenant.orgId, project: tenant.projectId });
  const state = async (id: string) => (await owner.query(`select enabled, sync_cursor, last_sync_at, last_status, last_error_code
    from connectors where id = $1`, [id])).rows[0];
  const run = (id: string, override: Partial<ReturnType<typeof deps>> = {}) => runSync({ ...deps(), ...override }, id, "manual");
  const manual = (id: string, token = tenant.token, path = "acme/projects/web") => app.inject({
    method: "POST", url: `/v1/orgs/${path}/connectors/${id}/sync`, headers: { authorization: `Bearer ${token}` },
  });

  it("upserts accounts and preserves an existing display name when omitted", async () => {
    const ref = randomUUID();
    let options: ListOptions | undefined;
    let displayName: string | undefined = "Acme";
    let plan = "annual";
    const id = await seed("stripe", async (_config, _ctx, opts) => {
      options = opts;
      return { items: [{ externalRef: ref, attributes: { plan }, ...(displayName ? { displayName } : {}) }], nextCursor: null };
    });
    const initial = await run(id);
    expect(initial).toMatchObject({ status: "succeeded", itemsSeen: 1, itemsNew: 1 });
    displayName = undefined;
    plan = "monthly";
    expect(await run(id)).toMatchObject({ status: "succeeded", itemsNew: 1 });
    expect(options?.since?.toISOString()).toBe("startedAt" in initial ? initial.startedAt : undefined);
    const result = await owner.query("select display_name, attributes from accounts where org_id = $1 and external_ref = $2", [tenant.orgId, ref]);
    expect(result.rows).toEqual([{ display_name: "Acme", attributes: { plan: "monthly" } }]);
  });

  it("rejects connector accounts that violate CSV bounds", async () => {
    const items: ConnectorAccount[] = [
      { externalRef: "valid", attributes: { plan: "monthly" } },
      { externalRef: "invalid", attributes: { "invalid key": "x", plan: "é".repeat(257) } },
    ];
    const id = await seed("stripe", async () => ({ items, nextCursor: null }));
    expect(await run(id)).toMatchObject({ status: "failed", itemsSeen: 0, errorCode: "internal" });
    expect((await owner.query("select 1 from accounts where external_ref in ('valid', 'invalid')")).rowCount).toBe(0);
  });

  it("imports restricted documents and versions changed content without publishing", async () => {
    let text = quote;
    const id = await seed("notion", async () => ({ items: [doc(text)], nextCursor: null }));
    expect(await run(id)).toMatchObject({ status: "succeeded", itemsNew: 1 });
    const sources = async () => (await owner.query(`select id, external_id, sensitivity, version, body
      from source_documents where connector_id = $1`, [id])).rows;
    const [first] = await sources();
    expect(first).toMatchObject({ external_id: "doc-1", sensitivity: "restricted", version: 1, body: quote });
    await vi.waitFor(async () => {
      expect((await owner.query("select state from import_candidates where source_document_id = $1", [first.id])).rows)
        .toEqual([{ state: "proposed" }]);
    });
    expect(await run(id)).toMatchObject({ status: "succeeded", itemsSeen: 1, itemsNew: 0 });
    text += " Contact support for assistance.";
    expect(await run(id)).toMatchObject({ status: "succeeded", itemsNew: 1 });
    expect(await sources()).toEqual([{ ...first, body: text, version: 2 }]);
    await vi.waitFor(async () => {
      expect((await owner.query("select status from imports where source_document_id = $1", [first.id])).rows)
        .toEqual([{ status: "ready" }, { status: "ready" }]);
    });
    expect((await owner.query("select 1 from promises where org_id = $1", [tenant.orgId])).rowCount).toBe(0);
  });

  it("stores a document and marks extraction unavailable with no active model", async () => {
    const id = await seed("notion", async () => ({ items: [doc(quote)], nextCursor: null }));
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    try {
      expect(await runSync(deps(noModel.connectorSync), id, "manual")).toMatchObject({ status: "succeeded", itemsNew: 1 });
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await owner.query(`select s.body, i.status, i.error_code from imports i
      join source_documents s on s.id = i.source_document_id where s.connector_id = $1`, [id])).rows).toEqual([
      { body: quote, status: "failed", error_code: "extraction_unavailable" },
    ]);
  });

  it("stores documents larger than the URL upload limit without sending them to a model", async () => {
    const text = "a".repeat(1024 * 1024 + 1);
    const id = await seed("notion", async () => ({ items: [doc(text)], nextCursor: null }));
    expect(await run(id)).toMatchObject({ status: "succeeded", itemsNew: 1 });
    expect((await owner.query(`select octet_length(s.body) as bytes, i.status, i.error_code from imports i
      join source_documents s on s.id = i.source_document_id where s.connector_id = $1`, [id])).rows).toEqual([
      { bytes: text.length, status: "failed", error_code: "source_too_large_for_extraction" },
    ]);
  });

  it("masks and truncates ticket evidence before writing and isolates it through RLS", async () => {
    const id = await seed("freshdesk", async () => ({ items: [ticket("t-1")], nextCursor: null }));
    expect(await run(id)).toMatchObject({ status: "succeeded", itemsNew: 1 });
    expect(await run(id)).toMatchObject({ status: "succeeded", itemsNew: 0 });
    const { rows } = await owner.query("select *, char_length(body_masked) as size from support_tickets");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      external_id: "t-1", subject_masked: "Email [email]", body_masked: expect.stringMatching(/^Call \[phone\] then use \[number\] /),
      size: 2000, requester_ref: "req-1", tags: ["billing"], created_at: new Date("2026-01-01T12:00:00Z"),
    });
    await transaction(pool, async (db) => {
      await setTenant(db, other.orgId);
      expect((await db.query("select id from support_tickets")).rowCount).toBe(0);
    });
  });

  it("rolls back items and their cursor together, then resumes from the last committed page", async () => {
    let broken = true;
    const cursors: Array<string | null | undefined> = [];
    const id = await seed("freshdesk", async (_cfg, _ctx, options) => {
      cursors.push(options?.cursor);
      return options?.cursor
        ? { items: [ticket("second"), ticket("third", broken ? { createdAt: "not a timestamp" } : {})], nextCursor: null }
        : { items: [ticket("first")], nextCursor: "page-two" };
    });
    const result = await run(id);
    expect(result).toMatchObject({ status: "failed", itemsSeen: 1, itemsNew: 1, errorCode: "internal" });
    expect(await state(id)).toMatchObject({ sync_cursor: "page-two", last_sync_at: null });
    expect((await owner.query("select external_id from support_tickets")).rows).toEqual([{ external_id: "first" }]);
    broken = false;
    expect(await run(id)).toMatchObject({ status: "succeeded", itemsSeen: 2, itemsNew: 2 });
    expect(cursors).toEqual([null, "page-two", "page-two"]);
    expect(await state(id)).toMatchObject({
      sync_cursor: null, last_sync_at: "startedAt" in result ? new Date(result.startedAt) : undefined,
    });
  });

  it("stores only safe failure codes and disables a connector on auth failure", async () => {
    const body = "untrusted upstream response";
    const id = await seed("stripe", async () => { throw new ConnectorError("auth_failed", `${body} ${secret} ${extra}`); });
    const response = await manual(id);
    expect(response.statusCode).toBe(202);
    await vi.waitFor(async () => {
      expect(await state(id)).toMatchObject({ enabled: false, last_status: "failed", last_error_code: "auth_failed" });
    });
    const disabled = await manual(id);
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json().code).toBe("connector_disabled");
    const runs = await owner.query("select * from connector_runs where connector_id = $1", [id]);
    const audit = await owner.query("select action, data from audit_events where subject_id = $1 and action like 'connector.sync_%' order by seq", [id]);
    expect(runs.rows).toHaveLength(1);
    expect(runs.rows[0]).toMatchObject({ status: "failed", error_code: "auth_failed" });
    expect(audit.rows).toEqual([
      { action: "connector.sync_started", data: { status: "running", itemsSeen: 0, itemsNew: 0 } },
      { action: "connector.sync_finished", data: { status: "failed", itemsSeen: 0, itemsNew: 0 } },
    ]);
    const output = JSON.stringify([runs.rows, audit.rows, logs, response.body, disabled.body]);
    for (const value of [secret, extra, body]) expect(output).not.toContain(value);
  });

  it("resumes rate-limited work on the next scheduled tick", async () => {
    const lastSync = new Date("2025-01-01");
    const cursors: Array<string | null | undefined> = [];
    let throttled = true;
    const id = await seed("stripe", async (_cfg, _ctx, options) => {
      expect(options?.since).toEqual(lastSync);
      cursors.push(options?.cursor);
      if (options?.cursor && throttled) throw new ConnectorError("rate_limited", "retry later");
      return { items: [], nextCursor: options?.cursor ? null : "next" };
    }, { lastSync });
    expect(await run(id)).toMatchObject({ status: "failed", errorCode: "rate_limited" });
    expect(await state(id)).toMatchObject({ sync_cursor: "next", enabled: true });
    throttled = false;
    await syncDueConnectors(app.connectorSync, { intervalMinutes: 5, concurrency: 2 }, new AbortController().signal, vi.fn());
    expect(cursors).toEqual([null, "next", "next"]);
    expect(await state(id)).toMatchObject({ sync_cursor: null, last_status: "succeeded" });
  });

  it.each([{ maxPages: 1 }, { maxItems: 1 }])("stops cleanly at the run cap %o", async (limits) => {
    const id = await seed("stripe", async (_cfg, _ctx, options) => ({
      items: [{ externalRef: randomUUID(), attributes: {} }], nextCursor: options?.cursor ? null : "next",
    }));
    expect(await run(id, limits)).toMatchObject({ status: "succeeded", itemsSeen: 1 });
    expect(await state(id)).toMatchObject({ sync_cursor: "next", last_sync_at: null });
    expect(await run(id, limits)).toMatchObject({ status: "succeeded", itemsSeen: 1 });
    expect(await state(id)).toMatchObject({ sync_cursor: null, last_sync_at: expect.any(Date) });
  });

  it("honors the deadline even when an upstream call waits indefinitely", async () => {
    const id = await seed("stripe", async () => new Promise(() => {}));
    expect(await run(id, { timeoutMs: 50 })).toMatchObject({ status: "succeeded", itemsSeen: 0 });
    expect(await state(id)).toMatchObject({ sync_cursor: null, last_sync_at: null });
  });

  it("abandons an uncommitted page blocked by a database lock at the run deadline", async () => {
    let subject = "original";
    const id = await seed("freshdesk", async () => ({ items: [ticket("locked", { subject })], nextCursor: null }));
    expect(await run(id)).toMatchObject({ status: "succeeded", itemsNew: 1 });
    const initial = await state(id);
    subject = "updated";
    await transaction(owner, async (db) => {
      await db.query("select id from support_tickets where connector_id = $1 for update", [id]);
      let guard: NodeJS.Timeout | undefined;
      try {
        const blocked = new Promise<never>((_, reject) => {
          guard = setTimeout(() => reject(new Error("Sync exceeded its database deadline")), 500);
        });
        expect(await Promise.race([run(id, { timeoutMs: 100 }), blocked]))
          .toMatchObject({ status: "succeeded", itemsSeen: 0 });
      } finally {
        clearTimeout(guard);
      }
      expect(await state(id)).toMatchObject({ last_sync_at: initial.last_sync_at });
    });
    expect((await owner.query("select subject_masked from support_tickets where connector_id = $1", [id])).rows)
      .toEqual([{ subject_masked: "original" }]);
  });

  it("returns 202 before syncing and rejects unauthorized, cross-tenant and concurrent triggers", async () => {
    const gate = deferred();
    const id = await seed("stripe", async () => {
      await gate.promise;
      return { items: [], nextCursor: null };
    });
    try {
      expect((await manual(id, reader)).statusCode).toBe(403);
      expect((await manual(id, orgAdmin, "acme/projects/mobile")).statusCode).toBe(404);
      expect((await manual(id, other.token, "other/projects/web")).statusCode).toBe(404);
      expect((await manual(id, other.token)).statusCode).toBe(403);

      const accepted = await manual(id);
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toEqual({ run: { id: expect.any(String), startedAt: expect.any(String), status: "running" } });
      const overlapping = await manual(id);
      expect(overlapping.statusCode).toBe(200);
      expect(overlapping.json()).toEqual({ skipped: "already_running" });
      expect(await run(id)).toEqual({ skipped: "already_running" });
      expect((await owner.query("select id, status from connector_runs where connector_id = $1", [id])).rows)
        .toEqual([{ id: accepted.json().run.id, status: "running" }]);
    } finally {
      gate.resolve();
    }
    await vi.waitFor(async () => { expect(await state(id)).toMatchObject({ last_status: "succeeded" }); });
  });

  it("schedules enabled, due connectors across tenants and bounds concurrency", async () => {
    const due: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const gate = deferred();
    const list: AnyConnector["list"] = async ({ fixture }) => {
      due.push(fixture);
      peak = Math.max(peak, ++inFlight);
      await gate.promise;
      inFlight--;
      return { items: [], nextCursor: null };
    };
    const never = await seed("stripe", list);
    const older = await seed("stripe", list, { lastSync: new Date("2025-01-01") });
    const acrossTenant = await seed("stripe", list, { tenant: other });
    await seed("stripe", list, { enabled: false });
    await seed("stripe", list, { lastSync: new Date() });
    const warn = vi.fn();
    const running = syncDueConnectors(app.connectorSync, { intervalMinutes: 5, concurrency: 2 }, new AbortController().signal, warn);
    try {
      await vi.waitFor(() => { expect(inFlight).toBe(2); });
    } finally {
      gate.resolve();
      await running;
    }
    expect(peak).toBe(2);
    expect(due.sort()).toEqual([never, older, acrossTenant].sort());
    expect(warn).not.toHaveBeenCalled();
  });

  it("aborts scheduled work on shutdown and releases the lock", async () => {
    const called = deferred();
    const id = await seed("stripe", async () => {
      called.resolve();
      return new Promise(() => {});
    });
    const stop = startConnectorScheduler(app.connectorSync, { intervalMinutes: 5, concurrency: 1 }, vi.fn());
    try {
      await called.promise;
    } finally {
      await stop();
    }
    expect(await state(id)).toMatchObject({ last_status: "failed", last_error_code: "aborted" });
    inputs.set(id, async () => ({ items: [], nextCursor: null }));
    expect(await run(id)).toMatchObject({ status: "succeeded" });
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
