import { createHash, randomBytes } from "node:crypto";
import {
  classifyExtractionError, DEFAULT_RETRY_POLICY, extractCandidates, retryDelayMs, type ModelClient, type RetryPolicy, type SourceKind,
} from "@getdivina/importers";
import type { Pool, PoolClient } from "pg";
import { databaseCode, setTenant, transaction } from "./db.js";
import { setSourceReader } from "./source-visibility.js";

/**
 * Durable extraction worker. The queue is the `extraction_jobs` table (migration 0094):
 *
 *   enqueue  -> row `queued` in the same transaction as its `imports` row
 *   claim    -> FOR UPDATE SKIP LOCKED, state `running`, a lease token and an expiry; attempts + 1
 *   heartbeat-> the owner extends the expiry while it works; a crashed owner stops, the lease lapses, the job is claimed again
 *   finish   -> results and `succeeded` commit together, fenced by the lease token (a worker that lost its lease writes nothing)
 *   failure  -> transient: back to `queued` after a backoff; permanent: `failed`; attempts used up: `dead` (dead letter)
 *   shutdown -> `stop()` lets running jobs finish for a grace period, then releases the leases it still holds
 *
 * Any number of workers, in any number of processes, may run against one database. Provider and document text are
 * never logged or stored on failure; only ids and stable codes.
 */

export interface WorkerLog {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
  error(fields: object, message: string): void;
}

export interface WorkerTiming {
  /** How long a lease lasts without a heartbeat, ms. Default 60 000. */
  leaseMs: number;
  /** Heartbeat period, ms. Default a third of the lease. */
  heartbeatMs: number;
  /** How often to look for due jobs, ms. Default 2 000. */
  pollMs: number;
  /** On `stop()`, how long running jobs may finish before their leases are released, ms. Default 10 000. */
  shutdownGraceMs: number;
}

export interface ExtractionWorkerOptions {
  pool: Pool;
  model: ModelClient;
  /** Label stored on the lease for operators. Default: random. */
  workerId?: string;
  /** Jobs this worker runs at once. Default 2. */
  concurrency?: number;
  retry?: Partial<RetryPolicy>;
  timing?: Partial<WorkerTiming>;
  log?: WorkerLog;
}

export function resolveTiming(partial: Partial<WorkerTiming> = {}): WorkerTiming {
  const leaseMs = partial.leaseMs ?? 60_000;
  return {
    leaseMs,
    heartbeatMs: partial.heartbeatMs ?? Math.max(10, Math.floor(leaseMs / 3)),
    pollMs: partial.pollMs ?? 2_000,
    shutdownGraceMs: partial.shutdownGraceMs ?? 10_000,
  };
}

interface Claim {
  org: string;
  jobId: string;
  importId: string;
  sourceId: string;
  contentSha256: Buffer | null;
  token: string;
  attempt: number;
  maxAttempts: number;
}

interface Running { claim: Claim; heartbeat: NodeJS.Timeout; lost: boolean; beating: boolean }

/** Thrown inside a transaction when the lease token no longer matches, so the transaction rolls back. */
class LeaseLost extends Error {
  constructor() {
    super("lease lost");
    this.name = "LeaseLost";
  }
}

const noLog: WorkerLog = { info() {}, warn() {}, error() {} };

export class ExtractionWorker {
  readonly workerId: string;
  private readonly pool: Pool;
  private readonly model: ModelClient;
  private readonly concurrency: number;
  private readonly retry: RetryPolicy;
  private readonly timing: WorkerTiming;
  private readonly log: WorkerLog;
  private readonly running = new Map<string, Running>();
  private readonly settled: Promise<void>[] = [];
  private timer: NodeJS.Timeout | undefined;
  private ticking: Promise<void> | undefined;
  private again = false;
  private stopping = false;
  private crashed = false;
  private warnedDiscovery = false;

  constructor(options: ExtractionWorkerOptions) {
    this.pool = options.pool;
    this.model = options.model;
    this.workerId = options.workerId ?? `worker-${randomBytes(4).toString("hex")}`;
    this.concurrency = Math.max(1, options.concurrency ?? 2);
    this.retry = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.timing = resolveTiming(options.timing);
    this.log = options.log ?? noLog;
  }

  get extractor(): string {
    return `model:${this.model.id}`;
  }

  /** Begin polling. Safe to call once. */
  start(): void {
    if (this.timer || this.stopping) return;
    this.timer = setInterval(() => this.kick(), this.timing.pollMs);
    this.kick();
  }

  /** Ask for a scan soon, for example right after enqueueing. Coalesces with a scan already running. */
  kick(): void {
    if (this.stopping) return;
    if (this.ticking) {
      this.again = true;
      return;
    }
    this.ticking = this.tick().finally(() => {
      this.ticking = undefined;
      if (this.again) {
        this.again = false;
        this.kick();
      }
    });
  }

  /** Claims and runs jobs until none is due, then waits for them. For tests and one-shot runs. */
  async drain(): Promise<number> {
    let done = 0;
    for (;;) {
      const claim = await this.claimNext();
      if (!claim) break;
      await this.execute(claim);
      done++;
    }
    return done;
  }

  /** Resolves when a scan in progress and every job it started have finished. */
  async idle(): Promise<void> {
    while (this.ticking || this.settled.length) {
      await Promise.allSettled([this.ticking, ...this.settled.splice(0)]);
    }
  }

  /**
   * Graceful shutdown. Stops claiming, lets running jobs finish for `shutdownGraceMs`, then releases the leases of
   * any still running (their attempt is given back) so another worker can take them at once.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.ticking?.catch(() => undefined);
    const finished = Promise.allSettled([...this.settled, this.waitForEmpty()]);
    let grace: NodeJS.Timeout | undefined;
    await Promise.race([finished, new Promise<void>((resolve) => { grace = setTimeout(resolve, this.timing.shutdownGraceMs); })]);
    clearTimeout(grace);
    const left = [...this.running.values()];
    for (const job of left) clearInterval(job.heartbeat);
    await Promise.all(left.map((job) => this.release(job.claim)));
    this.running.clear();
  }

  /**
   * Test hook that simulates `kill -9`: no more heartbeats, no completion writes, leases are NOT released. The job
   * only becomes claimable again when its lease expires.
   */
  crash(): void {
    this.crashed = true;
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const job of this.running.values()) clearInterval(job.heartbeat);
  }

  // ------------------------------------------------------------------ scanning and claiming

  private async tick(): Promise<void> {
    while (!this.stopping && this.running.size < this.concurrency) {
      const claim = await this.claimNext().catch((error) => {
        if (!this.warnedDiscovery) {
          this.warnedDiscovery = true;
          this.log.warn({ code: databaseCode(error) }, "extraction worker could not claim jobs");
        }
        return undefined;
      });
      if (!claim) return;
      this.warnedDiscovery = false;
      const run = this.execute(claim).catch(() => undefined);
      this.settled.push(run);
      void run.finally(() => {
        const at = this.settled.indexOf(run);
        if (at >= 0) this.settled.splice(at, 1);
        this.kick();
      });
    }
  }

  private waitForEmpty(): Promise<void> {
    return new Promise((resolve) => {
      const check = () => (this.running.size === 0 ? resolve() : setTimeout(check, 10).unref());
      check();
    });
  }

  private async claimNext(): Promise<Claim | undefined> {
    if (this.stopping) return undefined;
    const { rows } = await this.pool.query<{ org_id: string }>("select public.extraction_job_orgs() as org_id");
    const orgs = rows.map((r) => r.org_id).sort(() => Math.random() - 0.5);
    for (const org of orgs) {
      if (this.stopping) return undefined;
      const claim = await transaction(this.pool, async (db) => {
        await setTenant(db, org);
        return this.claimInOrg(db, org);
      });
      if (claim) {
        if (this.stopping) {
          if (!this.crashed) await this.release(claim);
          return undefined;
        }
        this.begin(claim);
        return claim;
      }
    }
    return undefined;
  }

  private async claimInOrg(db: PoolClient, org: string): Promise<Claim | undefined> {
    // Jobs whose lease lapsed with no attempts left are dead-lettered, so a poison job cannot be retried forever.
    await db.query(`
      with dead as (
        update extraction_jobs set state = 'dead', last_error_code = 'interrupted', lease_token = null, lease_owner = null,
          lease_expires_at = null, finished_at = clock_timestamp(), updated_at = clock_timestamp()
        where org_id = $1 and state = 'running' and lease_expires_at <= clock_timestamp() and attempts >= max_attempts
        returning import_id)
      update imports set status = 'failed', error_code = 'interrupted', finished_at = clock_timestamp()
      from dead where imports.org_id = $1 and imports.id = dead.import_id`, [org]);
    const { rows: [due] } = await db.query<{ id: string }>(`
      select j.id from extraction_jobs j
      join imports i on i.org_id = j.org_id and i.id = j.import_id
      join source_documents s on s.org_id = i.org_id and s.id = i.source_document_id
      where j.org_id = $1 and i.extractor = $2 and ($3 or s.sensitivity <> 'restricted') and j.attempts < j.max_attempts
        and ((j.state = 'queued' and j.run_after <= clock_timestamp())
          or (j.state = 'running' and j.lease_expires_at <= clock_timestamp()))
      order by j.run_after, j.id limit 1 for update of j skip locked`,
    [org, this.extractor, this.model.allowRestricted === true]);
    if (!due) return undefined;
    const { rows: [claimed] } = await db.query<{ id: string; import_id: string; attempts: number; max_attempts: number; lease_token: string }>(`
      update extraction_jobs set state = 'running', attempts = attempts + 1, lease_token = gen_random_uuid(), lease_owner = $3,
        lease_expires_at = clock_timestamp() + make_interval(secs => $4::float8 / 1000), heartbeat_at = clock_timestamp(),
        updated_at = clock_timestamp()
      where org_id = $1 and id = $2
      returning id, import_id, attempts, max_attempts, lease_token`, [org, due.id, this.workerId, this.timing.leaseMs]);
    const { rows: [imp] } = await db.query<{ source_document_id: string; content_sha256: Buffer | null }>(`
      update imports set status = 'running' where org_id = $1 and id = $2 and status in ('queued', 'running')
      returning source_document_id, content_sha256`, [org, claimed!.import_id]);
    if (!imp) throw new LeaseLost(); // the import was finalised elsewhere; roll the claim back
    return {
      org, jobId: claimed!.id, importId: claimed!.import_id, sourceId: imp.source_document_id, contentSha256: imp.content_sha256,
      token: claimed!.lease_token, attempt: claimed!.attempts, maxAttempts: claimed!.max_attempts,
    };
  }

  private begin(claim: Claim): Running {
    const job: Running = { claim, lost: false, beating: false, heartbeat: setInterval(() => void this.beat(job), this.timing.heartbeatMs) };
    job.heartbeat.unref();
    this.running.set(claim.token, job);
    return job;
  }

  private async beat(job: Running): Promise<void> {
    if (this.crashed || job.lost || job.beating) return;
    job.beating = true;
    const { claim } = job;
    try {
      await transaction(this.pool, async (db) => {
        await setTenant(db, claim.org);
        await this.fence(db, claim);
        await db.query(`
          update extraction_jobs set lease_expires_at = clock_timestamp() + make_interval(secs => $4::float8 / 1000),
            heartbeat_at = clock_timestamp(), updated_at = clock_timestamp()
          where org_id = $1 and id = $2 and lease_token = $3 and state = 'running'`,
        [claim.org, claim.jobId, claim.token, this.timing.leaseMs]);
      });
    } catch (error) {
      if (error instanceof LeaseLost) {
        job.lost = true;
        clearInterval(job.heartbeat);
        this.log.warn({ jobId: claim.jobId }, "extraction lease lost; the result will be discarded");
      }
      // A missed heartbeat is survivable; the lease only lapses if they keep failing.
    } finally {
      job.beating = false;
    }
  }

  // ------------------------------------------------------------------ running one job

  private async execute(claim: Claim): Promise<void> {
    const job = this.running.get(claim.token) ?? this.begin(claim);
    try {
      const source = await transaction(this.pool, async (db) => {
        await setTenant(db, claim.org);
        const { rows: [requester] } = await db.query<{ requested_by: string }>(
          "select requested_by from imports where org_id = $1 and id = $2", [claim.org, claim.importId]);
        if (requester) await setSourceReader(db, requester.requested_by);
        const { rows: [row] } = await db.query<{
          id: string; title: string; import_kind: SourceKind; sensitivity: "public" | "internal" | "restricted";
          uri: string | null; body: string; project_id: string; sha256: Buffer;
        }>(`select s.id, s.title, s.import_kind, s.sensitivity, s.uri, s.body, s.project_id, s.sha256
            from imports i join source_documents s on s.org_id = i.org_id and s.id = i.source_document_id
            where i.org_id = $1 and i.id = $2 and s.id = $3
              and source_is_visible(s.org_id, s.id, s.project_id)
              and ((s.connector_id is not null and i.requested_by like 'system:connector-%')
                or exists (select from api_tokens t where t.org_id = s.org_id
                  and 'token:' || t.id = i.requested_by and t.revoked_at is null and t.expires_at > statement_timestamp()
                  and (t.project_ids is null or s.project_id = any(t.project_ids))
                  and t.scopes @> array['admin', 'promises:write'])
                or exists (select from memberships m where m.org_id = s.org_id
                  and 'user:' || m.user_id = i.requested_by and m.role in ('admin', 'editor')))`, [claim.org, claim.importId, claim.sourceId]);
        return row;
      });
      if (!source || (claim.contentSha256 && !source.sha256.equals(claim.contentSha256))) {
        return await this.finishFailure(claim, { code: "source_changed", retryable: false });
      }
      const result = await extractCandidates({
        id: source.id, kind: source.import_kind, title: source.title, text: source.body, sensitivity: source.sensitivity,
        ...(source.uri ? { url: source.uri } : {}),
      }, this.model);
      if (this.crashed || job.lost) return;
      await this.finishSuccess(claim, source, result);
    } catch (error) {
      if (this.crashed || error instanceof LeaseLost) {
        if (error instanceof LeaseLost) this.log.warn({ jobId: claim.jobId }, "extraction result discarded: lease lost");
        return;
      }
      const failure = classifyExtractionError(error);
      this.log.error({ jobId: claim.jobId, importId: claim.importId, attempt: claim.attempt, code: failure.code }, "extraction failed");
      await this.finishFailure(claim, failure).catch(() => {
        this.log.error({ jobId: claim.jobId }, "could not record extraction failure; the lease will expire and the job retry");
      });
    } finally {
      clearInterval(job.heartbeat);
      this.running.delete(claim.token);
    }
  }

  /** Lock the current lease, then check expiry on the database clock after any wait for the lock. */
  private async fence(db: PoolClient, claim: Claim): Promise<void> {
    const { rowCount } = await db.query(`
      with held as materialized (
        select lease_expires_at from extraction_jobs
        where org_id = $1 and id = $2 and lease_token = $3 and state = 'running' for update
      )
      select 1 from held where lease_expires_at > clock_timestamp()`,
    [claim.org, claim.jobId, claim.token]);
    if (!rowCount) throw new LeaseLost();
  }

  private async finishSuccess(
    claim: Claim, source: { id: string; body: string; project_id: string; sha256: Buffer },
    result: Awaited<ReturnType<typeof extractCandidates>>,
  ): Promise<void> {
    const { org, importId } = claim;
    await transaction(this.pool, async (db) => {
      await setTenant(db, org);
      await this.fence(db, claim);
      // A source edited while the model ran would make the stored offsets wrong: refuse to store them.
      const { rows: [now] } = await db.query<{ sha256: Buffer }>(
        "select sha256 from source_documents where org_id = $1 and id = $2 for share", [org, source.id]);
      if (!now?.sha256.equals(source.sha256)) {
        await this.markFinal(db, claim, "failed", "source_changed");
        return;
      }
      // Clauses that left the document can no longer be confirmed.
      await db.query(`
        update import_candidates set state = 'superseded'
        where org_id = $1 and source_document_id = $2 and state = 'proposed' and position(quote in $3) = 0`,
      [org, source.id, source.body]);
      const known = new Set((await db.query<{ quote_hash: Buffer }>(`
        select quote_hash from import_candidates where org_id = $1 and source_document_id = $2 and state <> 'superseded'`,
      [org, source.id])).rows.map((r) => r.quote_hash.toString("hex")));
      let skipped = 0;
      let stored = 0;
      for (const c of result.candidates) {
        const quoteHash = createHash("sha256").update(c.quote).digest();
        if (known.has(quoteHash.toString("hex"))) { skipped++; continue; } // already proposed, confirmed or rejected: remembered
        known.add(quoteHash.toString("hex"));
        const proposed = {
          id: c.id, promise: c.promise, ...(c.value ? { value: c.value } : {}), ...(c.scope ? { scope: c.scope } : {}),
          source: c.source, severity: c.severity, ...(c.owner ? { owner: c.owner } : {}),
        };
        await db.query(`
          insert into import_candidates (org_id, import_id, source_document_id, project_id, proposed, original, locator, quote,
            quote_start, quote_end, quote_hash, confidence, rationale, adjustments, state)
          values ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'proposed')`,
        [org, importId, source.id, source.project_id, JSON.stringify(proposed), c.quoteLocation.locator ?? null, c.quote,
          c.quoteLocation.start, c.quoteLocation.end, quoteHash, c.confidence, c.rationale, JSON.stringify(c.adjustments ?? [])]);
        stored++;
      }
      for (const u of result.unconverted) {
        await db.query(`
          insert into import_unconverted (org_id, import_id, source_document_id, quote, reason, locator, quote_start, quote_end)
          values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [org, importId, source.id, u.quote, u.reason, u.quoteLocation?.locator ?? null, u.quoteLocation?.start ?? null, u.quoteLocation?.end ?? null]);
      }
      const rejected: Record<string, number> = {};
      for (const r of result.rejected) rejected[r.reason] = (rejected[r.reason] ?? 0) + 1;
      const stats = {
        chunks: result.chunks, candidates: stored, unconverted: result.unconverted.length,
        skippedKnown: skipped, rejected, droppedFields: result.droppedFields,
      };
      await db.query(`update imports set status = 'ready', stats = $3, error_code = null, finished_at = clock_timestamp()
        where org_id = $1 and id = $2`, [org, importId, JSON.stringify(stats)]);
      await db.query(`
        update extraction_jobs set state = 'succeeded', lease_token = null, lease_owner = null, lease_expires_at = null,
          last_error_code = null, finished_at = clock_timestamp(), updated_at = clock_timestamp()
        where org_id = $1 and id = $2`, [org, claim.jobId]);
    }).catch((error) => {
      if (error instanceof LeaseLost) {
        this.log.warn({ jobId: claim.jobId }, "extraction result discarded: lease lost");
        return;
      }
      throw error;
    });
  }

  private async markFinal(db: PoolClient, claim: Claim, state: "failed" | "dead", code: string): Promise<void> {
    await db.query(`
      update extraction_jobs set state = $3, last_error_code = $4, lease_token = null, lease_owner = null,
        lease_expires_at = null, finished_at = clock_timestamp(), updated_at = clock_timestamp()
      where org_id = $1 and id = $2`, [claim.org, claim.jobId, state, code]);
    await db.query(`update imports set status = 'failed', error_code = $3, finished_at = clock_timestamp()
      where org_id = $1 and id = $2`, [claim.org, claim.importId, code]);
  }

  private async finishFailure(claim: Claim, failure: { code: string; retryable: boolean }): Promise<void> {
    await transaction(this.pool, async (db) => {
      await setTenant(db, claim.org);
      await this.fence(db, claim);
      if (!failure.retryable) return this.markFinal(db, claim, "failed", failure.code);
      if (claim.attempt >= claim.maxAttempts) return this.markFinal(db, claim, "dead", failure.code);
      const delay = retryDelayMs(claim.attempt, this.retry);
      await db.query(`
        update extraction_jobs set state = 'queued', last_error_code = $3, lease_token = null, lease_owner = null,
          lease_expires_at = null, run_after = clock_timestamp() + make_interval(secs => $4::float8 / 1000),
          updated_at = clock_timestamp()
        where org_id = $1 and id = $2`, [claim.org, claim.jobId, failure.code, delay]);
      await db.query("update imports set status = 'queued' where org_id = $1 and id = $2", [claim.org, claim.importId]);
    }).catch((error) => {
      if (error instanceof LeaseLost) return;
      throw error;
    });
  }

  /** Give a held lease back and refund the attempt, so a restart does not eat the retry budget. */
  private async release(claim: Claim): Promise<void> {
    try {
      await transaction(this.pool, async (db) => {
        await setTenant(db, claim.org);
        await this.fence(db, claim);
        const { rowCount } = await db.query(`
          update extraction_jobs set state = 'queued', attempts = greatest(attempts - 1, 0), lease_token = null, lease_owner = null,
            lease_expires_at = null, run_after = clock_timestamp(), updated_at = clock_timestamp()
          where org_id = $1 and id = $2 and lease_token = $3 and state = 'running'`, [claim.org, claim.jobId, claim.token]);
        if (rowCount) await db.query("update imports set status = 'queued' where org_id = $1 and id = $2", [claim.org, claim.importId]);
      });
    } catch (error) {
      if (!(error instanceof LeaseLost)) this.log.warn({ jobId: claim.jobId }, "could not release extraction lease; it will expire");
    }
  }
}
