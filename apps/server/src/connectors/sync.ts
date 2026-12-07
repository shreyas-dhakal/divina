import { performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";
import { connectorAccountRows, upsertAccounts } from "../accounts.js";
import { setAuditActor } from "../audit.js";
import { clientTransaction, databaseCode, setTenant } from "../db.js";
import type { ConnectorImports } from "../imports.js";
import { Problem } from "../problem.js";
import { openCredentials } from "./credentials.js";
import { maskTicketText } from "./mask.js";
import { getConnector } from "./registry.js";
import {
  ConnectorError, type AnyConnector, type ConnectorDocument, type ConnectorAccount, type ConnectorTicket, type ListOptions,
} from "./types.js";

export interface SyncServices {
  pool: Pool;
  imports: ConnectorImports;
  encryptionKey?: Buffer;
  fetch?: typeof fetch;
  getConnector?: (type: string) => AnyConnector | undefined;
  maxPages?: number;
  maxItems?: number;
  timeoutMs?: number;
}

interface SyncDeps extends SyncServices {
  org: string;
  project: string;
  actor?: string;
  signal?: AbortSignal;
  intervalMinutes?: number;
}

type Trigger = "manual" | "schedule";
type Skipped = { skipped: "already_running" | "disabled" | "not_due" };
type RunResult = {
  id: string; startedAt: string; status: "succeeded" | "failed"; itemsSeen: number; itemsNew: number; errorCode: string | null;
};
type Running = { id: string; status: "running"; startedAt: string };
type StartResult = Skipped | {
  run: Running;
  completion: Promise<RunResult>;
};

interface ConnectorRow {
  connector_type: string;
  config: unknown;
  credentials_sealed: Buffer;
  enabled: boolean;
  sync_cursor: string | null;
  sync_started_at: Date | null;
  sync_page_size: number | null;
  last_sync_at: Date | null;
  due: boolean;
}

const lockKey = "hashtextextended('divina-connector:' || $1::text, 0)";

export async function runSync(deps: SyncDeps, connectorId: string, trigger: Trigger): Promise<Skipped | RunResult> {
  const started = await startConnectorSync(deps, connectorId, trigger);
  return "completion" in started ? started.completion : started;
}

/** Return only after the run row commits. The completion owns the lock and the connection. */
export async function startConnectorSync(deps: SyncDeps, connectorId: string, trigger: Trigger): Promise<StartResult> {
  const { org, project, signal } = deps;
  const actor = deps.actor ?? `system:connector-${trigger}`;
  const aborted = new AbortController();
  const runSignal = signal ? AbortSignal.any([signal, aborted.signal]) : aborted.signal;
  const client = await deps.pool.connect().catch(() => { throw syncFailure(); });
  let discard = false;
  let locked = false;
  let background = false;
  const onError = () => { discard = true; aborted.abort(); };
  client.on("error", onError);
  const release = async () => {
    try {
      if (locked && !discard) await client.query(`select pg_advisory_unlock(${lockKey})`, [connectorId]);
    } catch {
      discard = true;
    } finally {
      client.off("error", onError);
      client.release(discard);
    }
  };
  const scoped = <T>(work: (db: PoolClient) => Promise<T>) => clientTransaction(client, async (db) => {
    await setTenant(db, org);
    await setAuditActor(db, actor);
    return work(db);
  }, false, () => { discard = true; });

  const selector = [org, project, connectorId];
  let row: ConnectorRow;
  const timeoutMs = deps.timeoutMs ?? 10 * 60_000;
  const deadline = performance.now() + timeoutMs;
  try {
    const started = await scoped<Skipped | Running>(async (db) => {
      // Check tenant/project before touching the global lock, even with an owner connection in tests.
      const exists = await db.query<{ enabled: boolean }>(
        "select enabled from connectors where org_id = $1 and project_id = $2 and id = $3", selector);
      if (!exists.rows[0]) throw connectorNotFound();
      if (!exists.rows[0].enabled) return { skipped: "disabled" } as const;
      const lock = await db.query<{ acquired: boolean }>(`select pg_try_advisory_lock(${lockKey}) as acquired`, [connectorId]);
      locked = lock.rows[0]!.acquired;
      if (!locked) return { skipped: "already_running" } as const;
      const { rows: [current] } = await db.query<ConnectorRow>(`
        select connector_type, config, credentials_sealed, enabled, sync_cursor, sync_started_at, sync_page_size, last_sync_at,
          ($4::int is null or last_sync_at is null
           or last_sync_at <= statement_timestamp() - make_interval(mins => $4)) as due
        from connectors where org_id = $1 and project_id = $2 and id = $3 for update`,
      [...selector, trigger === "schedule" ? deps.intervalMinutes ?? null : null]);
      if (!current) throw connectorNotFound();
      if (!current.enabled) return { skipped: "disabled" } as const;
      if (!current.due) return { skipped: "not_due" } as const;
      if (runSignal.aborted) throw syncFailure();

      // Any earlier running row is orphaned: its process no longer holds the lock.
      await db.query(`update connector_runs set status = 'failed', finished_at = statement_timestamp(), error_code = 'internal'
        where org_id = $1 and project_id = $2 and connector_id = $3 and status = 'running'`, selector);
      const { rows: [inserted] } = await db.query<{ id: string; started_at: Date }>(`
        insert into connector_runs (org_id, project_id, connector_id) values ($1, $2, $3)
        returning id, started_at`, selector);
      await db.query(`update connectors set last_status = 'running', last_error_code = null
        where org_id = $1 and project_id = $2 and id = $3`, selector);
      row = current;
      return { id: inserted!.id, status: "running", startedAt: inserted!.started_at.toISOString() } as const;
    });
    if ("skipped" in started) return started;
    background = true;
    const completion = execute(started, row!).catch(() => { throw syncFailure(); }).finally(release);
    return { run: started, completion };
  } catch (error) {
    throw error instanceof Problem ? error : syncFailure();
  } finally {
    if (!background) await release();
  }

  async function execute(run: { id: string; startedAt: string }, current: ConnectorRow): Promise<RunResult> {
    const timer = new AbortController();
    const deadlineTimer = setTimeout(() => timer.abort(), Math.max(0, deadline - performance.now())).unref();
    const pageSignal = AbortSignal.any([runSignal, timer.signal]);
    const budgetEnded = () => timer.signal.aborted || performance.now() >= deadline;
    const checkTime = () => {
      if (runSignal.aborted || budgetEnded()) throw new ConnectorError("aborted", "Connector sync stopped");
    };
    let itemsSeen = 0;
    let itemsNew = 0;
    let errorCode: string | null = null;
    let cursor = current.sync_cursor;
    const maxItems = deps.maxItems ?? 5000;
    // Keep page size fixed across the sweep. Some connectors use page numbers as cursors.
    const pageSize = current.sync_page_size ?? Math.min(100, maxItems);
    const sweepStart = current.sync_started_at ?? run.startedAt;
    try {
      const connector = (deps.getConnector ?? getConnector)(current.connector_type);
      const credentials = deps.encryptionKey && openCredentials(deps.encryptionKey, org, project, connectorId, current.credentials_sealed);
      if (!connector || !credentials) throw syncFailure();
      const config = connector.validateConfig(current.config);
      const ctx = { fetch: deps.fetch ?? fetch, credentials, signal: pageSignal };
      for (let pages = 0; pages < (deps.maxPages ?? 50) && pageSize > 0 && pageSize <= maxItems - itemsSeen; pages++) {
        checkTime();
        const options: ListOptions = { cursor, limit: pageSize };
        if (current.last_sync_at) options.since = current.last_sync_at;
        const page = await abortable(pageSignal, () => connector.list(config, ctx, options));
        checkTime();
        if (page.items.length > pageSize || (page.nextCursor !== null && (page.nextCursor === cursor || !page.nextCursor))) {
          throw new ConnectorError("invalid_response", "Invalid connector page");
        }

        const committed = await scoped(async (db) => {
          checkTime();
          // Bound statements that wait on row locks while preserving a shorter operator timeout.
          const remainingMs = Math.max(1, Math.ceil(deadline - performance.now()));
          await db.query(`select set_config('statement_timeout', least($1::int, nullif(setting::int, 0))::text, true)
            from pg_settings where name = 'statement_timeout'`, [remainingMs]);
          const active = await db.query(`select 1 from connectors
            where org_id = $1 and project_id = $2 and id = $3 and enabled and config = $4::jsonb for update`,
          [...selector, JSON.stringify(current.config)]);
          if (!active.rowCount) throw new ConnectorError("aborted", "Connector was changed during sync");
          const jobs: Array<() => void> = [];
          let changed = 0;
          if (connector.kind === "accounts") {
            changed = await upsertAccounts(db, org, connectorAccountRows(page.items as ConnectorAccount[]), true);
          } else {
            for (const item of page.items) {
              checkTime();
              if (connector.kind === "documents") {
                const written = await deps.imports.store(db, { org, project, connector: connectorId, actor }, item as ConnectorDocument);
                if (!written) continue;
                changed++;
                if (written.enqueue) jobs.push(written.enqueue);
              } else {
                changed += await upsertTicket(db, selector, item as ConnectorTicket);
              }
            }
          }
          checkTime();
          await db.query(`update connectors set sync_cursor = $4,
              last_sync_at = case when $4::text is null then $5::timestamptz else last_sync_at end,
              sync_started_at = case when $4::text is not null then $5::timestamptz end,
              sync_page_size = case when $4::text is not null then $6::int end
            where org_id = $1 and project_id = $2 and id = $3`, [...selector, page.nextCursor, sweepStart, pageSize]);
          await db.query("update connector_runs set items_seen = $2, items_new = $3 where id = $1",
            [run.id, itemsSeen + page.items.length, itemsNew + changed]);
          checkTime();
          return { changed, jobs };
        });
        itemsSeen += page.items.length;
        itemsNew += committed.changed;
        for (const job of committed.jobs) job();
        cursor = page.nextCursor;
        if (cursor === null) break;
      }
    } catch (error) {
      const timedOut = budgetEnded() && ((error instanceof ConnectorError && error.code === "aborted")
        || databaseCode(error) === "57014");
      if (runSignal.aborted) errorCode = "aborted";
      else if (!timedOut) {
        errorCode = error instanceof ConnectorError && ERROR_CODES.has(error.code) ? error.code : "internal";
      }
    } finally {
      clearTimeout(deadlineTimer);
    }

    const status = errorCode ? "failed" : "succeeded";
    await scoped(async (db) => {
      // Keep lock order consistent with page writes and connector deletion.
      await db.query(`update connectors set last_status = $4, last_error_code = $5,
          enabled = case when $5 = 'auth_failed' and credentials_sealed = $6 and config = $7::jsonb then false else enabled end
        where org_id = $1 and project_id = $2 and id = $3`,
      [...selector, status, errorCode, current.credentials_sealed, JSON.stringify(current.config)]);
      await db.query(`update connector_runs set status = $2, error_code = $3, finished_at = statement_timestamp()
        where id = $1`, [run.id, status, errorCode]);
    });
    return { ...run, status, itemsSeen, itemsNew, errorCode };
  }
}

const ERROR_CODES = new Set(["auth_failed", "rate_limited", "upstream_error", "not_found", "invalid_response", "aborted"]);
const syncFailure = () => new Problem(500, "connector_sync_failed", "Connector sync could not be recorded");
const connectorNotFound = () => new Problem(404, "connector_not_found", "Connector not found");

function abortable<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new ConnectorError("aborted", "Connector sync stopped"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    void Promise.resolve().then(call).then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

async function upsertTicket(db: PoolClient, scope: string[], ticket: ConnectorTicket): Promise<number> {
  const { rowCount } = await db.query(`insert into support_tickets
    (org_id, project_id, connector_id, external_id, tags, created_at, subject_masked, body_masked, requester_ref)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    on conflict (connector_id, external_id) do update set tags = excluded.tags, subject_masked = excluded.subject_masked,
      body_masked = excluded.body_masked, requester_ref = excluded.requester_ref
    where (support_tickets.tags, support_tickets.subject_masked, support_tickets.body_masked, support_tickets.requester_ref)
      is distinct from (excluded.tags, excluded.subject_masked, excluded.body_masked, excluded.requester_ref)`,
  [...scope, ticket.externalId, ticket.tags, ticket.createdAt, maskTicketText(ticket.subject),
    maskTicketText(ticket.body).match(/^.{0,2000}/su)![0], ticket.requesterRef ?? null]);
  return rowCount ?? 0;
}
