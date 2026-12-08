import { randomBytes } from "node:crypto";
import { ModelRefusalError, type ModelClient, type ModelPrompt, type OutputSchema } from "@getdivina/importers";
import { Pool } from "pg";
import { humanSession } from "./human.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap } from "../src/bootstrap.js";
import { ExtractionWorker, type ExtractionWorkerOptions } from "../src/extraction-worker.js";
import { migrate } from "../src/migrate.js";
import { buildServer } from "../src/server.js";
import { installRuntimeGrants } from "./runtime-grants.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("DATABASE_URL is required for server tests in CI");
if (!databaseUrl) console.warn("Skipping extraction worker tests because DATABASE_URL is unset");

const ignorePoolError = () => undefined; // idle clients are terminated when the test database is dropped
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const CLAUSE = /Refunds are available within 30 days for case (\w+)\./;
const doc = (name: string) => `# Terms\n\n## 1 Refunds\nRefunds are available within 30 days for case ${name}.\n`;

/** Fake provider. Records calls per case. `behave` runs before each reply and may block, throw or count. */
class Model implements ModelClient {
  readonly calls: Record<string, number> = {};
  constructor(readonly id = "fake-worker", readonly allowRestricted = false,
    private readonly behave: (name: string, call: number) => Promise<void> | void = () => undefined) {}
  async complete<T>(prompt: ModelPrompt, _schema: OutputSchema<T>): Promise<T> {
    const match = CLAUSE.exec(prompt.user);
    const name = match?.[1] ?? "?";
    const call = (this.calls[name] = (this.calls[name] ?? 0) + 1);
    await this.behave(name, call);
    const quote = match?.[0];
    return {
      candidates: quote ? [{
        quote, promise: `Refunds within 30 days (${name})`, value: [{ key: "refund_window_days", value: "30" }], scope: [],
        severity: "review", confidence: 0.9, rationale: "Measurable refund window.",
      }] : [],
      unconverted: [],
    } as T;
  }
}

/** A promise that is resolved from outside, to hold a model call open. */
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

describe.skipIf(!databaseUrl)("durable extraction worker with PostgreSQL", () => {
  const suffix = randomBytes(6).toString("hex");
  const database = `divina_wrk_${suffix}`;
  const role = `divina_app_${suffix}`;
  const base = "/v1/orgs/acme/projects/web";
  const retry = { maxAttempts: 4, baseDelayMs: 500, maxDelayMs: 500 };
  const fast = { leaseMs: 2_000, heartbeatMs: 250, pollMs: 25, shutdownGraceMs: 100 };
  let control: Pool;
  let owner: Pool;
  let pool: Pool;
  let acmeId: string;
  let token: string;
  let otherToken: string;
  let server: Awaited<ReturnType<typeof buildServer>>;
  let counter = 0;
  const workers: ExtractionWorker[] = [];
  const auth = (t = token) => ({ authorization: `Bearer ${t}` });

  const worker = (model: ModelClient, extra: Partial<ExtractionWorkerOptions> = {}) => {
    const w = new ExtractionWorker({ pool, model, retry, timing: fast, concurrency: 2, ...extra });
    workers.push(w);
    return w;
  };
  const source = async (name: string, path = base, t = token) => {
    const r = await server.inject({
      method: "POST", url: `${path}/sources`, headers: auth(t),
      payload: { title: `doc-${name}-${++counter}`, kind: "terms", sensitivity: "internal", text: doc(name) },
    });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().id as string;
  };
  const enqueue = async (sourceId: string, path = base, t = token) => {
    const r = await server.inject({ method: "POST", url: `${path}/sources/${sourceId}/extract`, headers: auth(t) });
    expect(r.statusCode, r.body).toBe(202);
    return r.json() as { import: { id: string; status: string; job: { state: string; attempts: number; maxAttempts: number } } };
  };
  const status = async (importId: string, path = base, t = token) =>
    (await server.inject({ url: `${path}/imports/${importId}`, headers: auth(t) })).json();
  const job = async (importId: string) =>
    (await owner.query("select * from extraction_jobs where import_id = $1", [importId])).rows[0] as Record<string, any>;
  const candidates = async (importId: string) =>
    (await owner.query("select quote from import_candidates where import_id = $1", [importId])).rows.length;
  const expire = async (importId: string) => owner.query(
    "update extraction_jobs set lease_expires_at = clock_timestamp() - interval '1 second' where import_id = $1", [importId]);
  const until = async (check: () => Promise<boolean> | boolean, what: string, ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (await check()) return;
      await sleep(15);
    }
    throw new Error(`timed out waiting for ${what}`);
  };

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
    pool = new Pool({ connectionString: appUrl.href, max: 12 });
    pool.on("error", ignorePoolError);
    const scopes = ["promises:read", "promises:write", "admin"] as const;
    const acme = await bootstrap(owner, "acme", "web", [...scopes]);
    const other = await bootstrap(owner, "other", "web", [...scopes]);
    acmeId = acme.orgId;
    token = await humanSession(owner, acme.orgId);
    otherToken = await humanSession(owner, other.orgId);
    // The API only enqueues here (worker: false); each test drives its own workers.
    server = await buildServer(pool, {
      logger: false,
      imports: {
        extraction: "on", modelClient: new Model(), worker: false, retry,
        limits: { extractionsPerHour: 1000, activePerOrg: 1000 },
      },
    });
  }, 30_000);

  afterAll(async () => {
    for (const w of workers) w.crash();
    await server?.close();
    await pool?.end();
    await owner?.end();
    if (control) {
      try {
        await control.query(`drop database if exists ${database} with (force)`);
        await control.query(`drop role if exists ${role}`);
      } finally {
        await control.end();
      }
    }
  });

  it("enqueues atomically with the import and exposes job status through the existing endpoint", async () => {
    const sourceId = await source("alpha");
    const started = await enqueue(sourceId);
    expect(started.import).toMatchObject({ status: "queued", job: { state: "queued", attempts: 0, maxAttempts: 4, nextAttemptAt: null, lastErrorCode: null } });
    expect((await job(started.import.id)).state).toBe("queued");
    // Asking again while it is queued reuses the import and does not add a second job.
    const again = await server.inject({ method: "POST", url: `${base}/sources/${sourceId}/extract`, headers: auth() });
    expect(again.json()).toMatchObject({ reused: true, import: { id: started.import.id } });
    expect((await owner.query("select count(*)::int as n from extraction_jobs where import_id = $1", [started.import.id])).rows[0].n).toBe(1);

    const model = new Model();
    expect(await worker(model).drain()).toBe(1);
    expect(await status(started.import.id)).toMatchObject({
      status: "ready", errorCode: null, stats: { candidates: 1 },
      job: { state: "succeeded", attempts: 1, maxAttempts: 4, lastErrorCode: null },
    });
    expect(await candidates(started.import.id)).toBe(1);
    // Nothing is left to claim, and a second drain does not call the model again.
    expect(await worker(model).drain()).toBe(0);
    expect(model.calls).toEqual({ alpha: 1 });
  });

  it("survives a crash and restart mid-job: the lease lapses, another worker finishes once, the stale one writes nothing", async () => {
    const sourceId = await source("crash");
    const { import: imp } = await enqueue(sourceId);
    const hold = gate();
    const first = worker(new Model("fake-worker", false, (name, call) => (call === 1 ? hold.wait : undefined)));
    const running = first.drain(); // claims the job and blocks inside the model call
    await until(async () => (await job(imp.id)).state === "running", "the first worker to claim");
    expect(await status(imp.id)).toMatchObject({ status: "running", job: { state: "running", attempts: 1 } });
    first.crash(); // kill -9: no heartbeat, no release

    const second = worker(new Model());
    expect(await second.drain()).toBe(0); // the lease has not lapsed yet, so the job is not stolen
    await expire(imp.id);
    await until(async () => (await second.drain()) === 1, "the lapsed lease to be reclaimed");
    expect(await status(imp.id)).toMatchObject({ status: "ready", job: { state: "succeeded", attempts: 2 } });
    expect(await candidates(imp.id)).toBe(1);

    hold.open(); // the "dead" worker's model call returns late
    await running;
    expect(await candidates(imp.id)).toBe(1);
    expect(await status(imp.id)).toMatchObject({ status: "ready", job: { state: "succeeded", attempts: 2 } });
  });

  it("a heartbeat keeps a slow job from being stolen", async () => {
    const { import: imp } = await enqueue(await source("slow"));
    const hold = gate();
    const slow = worker(new Model("fake-worker", false, () => hold.wait));
    const running = slow.drain();
    try {
      await until(async () => (await job(imp.id)).state === "running", "the claim");
      const initialExpiry = (await job(imp.id)).lease_expires_at;
      await until(async () => (await job(imp.id)).heartbeat_at > initialExpiry, "a heartbeat after the original expiry");
      expect(await worker(new Model()).drain()).toBe(0);
    } finally {
      hold.open();
      await running;
    }
    expect(await status(imp.id)).toMatchObject({ status: "ready", job: { state: "succeeded", attempts: 1 } });
  });

  it("rejects a late result even before another worker reclaims the expired lease", async () => {
    const { import: imp } = await enqueue(await source("expired"));
    const hold = gate();
    const entered = gate();
    const first = worker(new Model("fake-worker", false, () => {
      entered.open();
      return hold.wait;
    }), { timing: { ...fast, leaseMs: 60_000, heartbeatMs: 20_000 } });
    const running = first.drain();
    await entered.wait;
    await expire(imp.id);
    // Stop drain from immediately claiming the expired job again, without stopping its active call.
    const stopping = first.stop();
    hold.open();
    await Promise.all([running, stopping]);
    expect(await candidates(imp.id)).toBe(0);
    expect(await worker(new Model()).drain()).toBe(1);
    expect(await status(imp.id)).toMatchObject({ status: "ready", job: { state: "succeeded", attempts: 2 } });
  });

  it("cannot revive an expired lease with a late heartbeat", async () => {
    const { import: imp } = await enqueue(await source("latebeat"));
    const hold = gate();
    const entered = gate();
    let lost = false;
    const first = worker(new Model("fake-worker", false, () => {
      entered.open();
      return hold.wait;
    }), { log: { info() {}, error() {}, warn() { lost = true; } } });
    const running = first.drain();
    await entered.wait;
    const { rows: [expired] } = await owner.query(`update extraction_jobs
      set lease_expires_at = clock_timestamp() - interval '1 second', heartbeat_at = null
      where import_id = $1 returning lease_expires_at`, [imp.id]);
    try {
      await until(async () => lost || !!(await job(imp.id)).heartbeat_at, "a heartbeat after lease expiry");
      expect((await job(imp.id)).lease_expires_at).toEqual(expired.lease_expires_at);
    } finally {
      first.crash();
      hold.open();
      await running;
    }
    expect(await worker(new Model()).drain()).toBe(1);
    expect(await status(imp.id)).toMatchObject({ status: "ready", job: { state: "succeeded", attempts: 2 } });
  });

  it("retries a transient failure with backoff and then succeeds", async () => {
    const { import: imp } = await enqueue(await source("flaky"));
    const model = new Model("fake-worker", false, (_n, call) => { if (call < 3) throw new Error("provider said: confidential document text"); });
    const w = worker(model);
    expect(await w.drain()).toBe(1);
    const waiting = await status(imp.id);
    expect(waiting).toMatchObject({ status: "queued", errorCode: null, job: { state: "queued", attempts: 1, lastErrorCode: "extraction_failed" } });
    expect(waiting.job.nextAttemptAt).toEqual(expect.any(String));
    expect(JSON.stringify(waiting)).not.toContain("confidential");
    expect(await w.drain()).toBe(0); // still backing off
    await until(async () => (await w.drain()) > 0 && (await job(imp.id)).attempts >= 2, "the second attempt");
    await until(async () => { await w.drain(); return (await job(imp.id)).state === "succeeded"; }, "success");
    expect(await status(imp.id)).toMatchObject({ status: "ready", job: { state: "succeeded", attempts: 3, lastErrorCode: null } });
    expect(model.calls.flaky).toBe(3);
    expect(await candidates(imp.id)).toBe(1);
  });

  it("dead-letters a job after max attempts and never claims it again; a new request starts a fresh import", async () => {
    const sourceId = await source("doomed");
    const { import: imp } = await enqueue(sourceId);
    const model = new Model("fake-worker", false, () => { throw new Error("always"); });
    const w = worker(model);
    await owner.query("update extraction_jobs set max_attempts = 2 where import_id = $1", [imp.id]);
    await until(async () => { await w.drain(); return (await job(imp.id)).state === "dead"; }, "dead letter");
    expect(await status(imp.id)).toMatchObject({ status: "failed", errorCode: "extraction_failed", job: { state: "dead", attempts: 2, maxAttempts: 2 } });
    const calls = model.calls.doomed;
    await sleep(120);
    expect(await w.drain()).toBe(0);
    expect(model.calls.doomed).toBe(calls);
    const fresh = await enqueue(sourceId);
    expect(fresh.import.id).not.toBe(imp.id);
    await owner.query("delete from extraction_jobs where import_id = $1", [fresh.import.id]); // keep later drains deterministic
    await owner.query("update imports set status = 'failed' where id = $1", [fresh.import.id]);
  });

  it("does not retry a permanent failure", async () => {
    const { import: imp } = await enqueue(await source("refused"));
    const model = new Model("fake-worker", false, () => { throw new ModelRefusalError(); });
    expect(await worker(model).drain()).toBe(1);
    expect(await status(imp.id)).toMatchObject({ status: "failed", errorCode: "model_refused", job: { state: "failed", attempts: 1 } });
    expect(model.calls.refused).toBe(1);
  });

  it("dead-letters a job whose lease keeps lapsing once its attempts are used up (a poison job)", async () => {
    const { import: imp } = await enqueue(await source("poison"));
    await owner.query("update extraction_jobs set max_attempts = 1 where import_id = $1", [imp.id]);
    const hold = gate();
    const doomed = worker(new Model("fake-worker", false, () => hold.wait));
    const running = doomed.drain();
    await until(async () => (await job(imp.id)).state === "running", "the claim");
    doomed.crash();
    await expire(imp.id);
    const model = new Model();
    expect(await worker(model).drain()).toBe(0);
    expect(await status(imp.id)).toMatchObject({ status: "failed", errorCode: "interrupted", job: { state: "dead", attempts: 1, lastErrorCode: "interrupted" } });
    expect(model.calls.poison).toBeUndefined();
    hold.open();
    await running;
    expect(await candidates(imp.id)).toBe(0);
  });

  it("runs every job exactly once across concurrent workers", async () => {
    const names = Array.from({ length: 16 }, (_, i) => `conc${i}`);
    const imports: string[] = [];
    for (const name of names) imports.push((await enqueue(await source(name))).import.id);
    const model = new Model("fake-worker", false, () => sleep(15));
    const pool3 = [worker(model), worker(model), worker(model)];
    for (const w of pool3) w.start();
    await until(async () => (await Promise.all(imports.map(job))).every((j) => j.state === "succeeded"), "all jobs", 15_000);
    for (const w of pool3) await w.stop();
    expect(Object.fromEntries(names.map((n) => [n, model.calls[n]]))).toEqual(Object.fromEntries(names.map((n) => [n, 1])));
    for (const id of imports) {
      expect((await job(id)).attempts).toBe(1);
      expect(await candidates(id)).toBe(1);
    }
    expect((await Promise.all(imports.map((id) => status(id)))).every((s) => s.status === "ready")).toBe(true);
  });

  it("drains with several workers calling drain() at once without double-claiming", async () => {
    const names = Array.from({ length: 8 }, (_, i) => `race${i}`);
    for (const name of names) await enqueue(await source(name));
    const model = new Model("fake-worker", false, () => sleep(10));
    const done = await Promise.all([worker(model).drain(), worker(model).drain(), worker(model).drain(), worker(model).drain()]);
    expect(done.reduce((a, b) => a + b, 0)).toBe(8);
    expect(names.every((n) => model.calls[n] === 1)).toBe(true);
  });

  it("releases its leases on graceful shutdown, refunding the attempt, so another worker takes over at once", async () => {
    const { import: imp } = await enqueue(await source("shutdown"));
    const hold = gate();
    const leaving = worker(new Model("fake-worker", false, () => hold.wait), { timing: { ...fast, leaseMs: 60_000, heartbeatMs: 20_000 } });
    leaving.start();
    await until(async () => (await job(imp.id)).state === "running", "the claim");
    expect((await job(imp.id)).lease_owner).toBe(leaving.workerId);
    await leaving.stop(); // grace 100 ms elapses with the model call still open
    expect(await job(imp.id)).toMatchObject({ state: "queued", attempts: 0, lease_token: null, lease_owner: null, lease_expires_at: null });
    expect(await status(imp.id)).toMatchObject({ status: "queued", job: { state: "queued", attempts: 0 } });

    const successor = new Model();
    expect(await worker(successor).drain()).toBe(1); // no 60 s wait for the lease
    expect(await status(imp.id)).toMatchObject({ status: "ready", job: { state: "succeeded", attempts: 1 } });
    hold.open(); // the released worker's call finishes late and is discarded
    await sleep(50);
    expect(await candidates(imp.id)).toBe(1);
  });

  it("lets a job finish during the shutdown grace period", async () => {
    const { import: imp } = await enqueue(await source("grace"));
    const w = worker(new Model("fake-worker", false, () => sleep(60)), { timing: { ...fast, shutdownGraceMs: 2000 } });
    w.start();
    await until(async () => (await job(imp.id)).state === "running", "the claim");
    await w.stop();
    expect(await status(imp.id)).toMatchObject({ status: "ready", job: { state: "succeeded", attempts: 1 } });
  });

  it("only claims jobs for its own provider, and restricted sources only with an allowing client", async () => {
    const { import: imp } = await enqueue(await source("provider"));
    const stranger = new Model("another-provider");
    expect(await worker(stranger).drain()).toBe(0);
    expect(stranger.calls).toEqual({});
    expect((await job(imp.id)).state).toBe("queued");
    expect(await worker(new Model()).drain()).toBe(1);

    const restricted = await server.inject({
      method: "POST", url: `${base}/sources`, headers: auth(),
      payload: { title: "secret", kind: "contract", sensitivity: "restricted", text: doc("secret") },
    });
    // This API instance only enqueues, like `server`, but its client may receive restricted text.
    const allowing = await buildServer(pool, {
      logger: false,
      imports: { extraction: "on", modelClient: new Model("fake-worker", true), worker: false, retry, limits: { extractionsPerHour: 1000, activePerOrg: 1000 } },
    });
    const r = await allowing.inject({ method: "POST", url: `${base}/sources/${restricted.json().id}/extract`, headers: auth() });
    expect(r.statusCode, r.body).toBe(202);
    await allowing.close();
    expect(await worker(new Model("fake-worker", false)).drain()).toBe(0);
    expect(await worker(new Model("fake-worker", true)).drain()).toBe(1);
    expect(await status(r.json().import.id)).toMatchObject({ status: "ready" });
  });

  it("keeps tenants apart: jobs are invisible across orgs and an org's job runs under its own tenant", async () => {
    const otherPath = "/v1/orgs/other/projects/web";
    const mine = (await enqueue(await source("mine"))).import.id;
    const theirs = (await enqueue(await source("theirs", otherPath, otherToken), otherPath, otherToken)).import.id;
    // The runtime role sees no jobs without a tenant, and the discovery function returns only org ids.
    expect((await pool.query("select * from extraction_jobs")).rowCount).toBe(0);
    const orgs = (await pool.query("select public.extraction_job_orgs() as org_id")).rows.map((r) => r.org_id);
    expect(orgs).toContain(acmeId);
    expect(orgs).toHaveLength(2);
    expect((await server.inject({ url: `${base}/imports/${theirs}`, headers: auth() })).statusCode).toBe(404);
    const model = new Model();
    expect(await worker(model).drain()).toBe(2);
    expect((await status(mine)).status).toBe("ready");
    expect((await status(theirs, otherPath, otherToken)).status).toBe("ready");
    expect(model.calls).toMatchObject({ mine: 1, theirs: 1 });
  });

  it("a worker that cannot be reached by the database keeps polling instead of crashing", async () => {
    const broken = new Pool({ connectionString: "postgresql://127.0.0.1:1/none", connectionTimeoutMillis: 200 });
    broken.on("error", ignorePoolError);
    const warnings: object[] = [];
    const w = new ExtractionWorker({ pool: broken, model: new Model(), timing: fast, log: { info() {}, error() {}, warn: (f) => { warnings.push(f); } } });
    w.start();
    await sleep(400);
    await w.stop();
    await broken.end();
    expect(warnings).toHaveLength(1); // logged once, not on every poll
  });
});
