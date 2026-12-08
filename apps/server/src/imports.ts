import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  AnthropicModelClient, extractCandidates, RestrictedDocumentError, type ModelClient, type SourceKind,
} from "@getdivina/importers";
import type { PromiseRecord } from "@getdivina/spec";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient, Pool } from "pg";
import { authenticateHuman, requireAdmin, setAuditActor } from "./audit.js";
import { sha256, type Scope, type Token, type TokenLimiter } from "./auth.js";
import { ConnectorError, type ConnectorDocument } from "./connectors/types.js";
import { setTenant, transaction } from "./db.js";
import { fetchPublicDocument, FetchBlocked, type FetchPolicy } from "./fetch-source.js";
import { invalid, Problem } from "./problem.js";
import { getPromise, writePromise } from "./promises.js";
import { readVisibility, setSourceReader } from "./source-visibility.js";
import { PROJECT_SLUG, readRecord } from "./validation.js";

const projectRoute = "/v1/orgs/:org/projects/:project";
// Sources, imports and candidates carry document text (possibly contract quotes): admin only, never a read-only agent token.
const SCOPES: Scope[] = ["admin", "promises:write"];
const KINDS: readonly SourceKind[] = ["terms", "contract", "compliance", "policy", "support", "call", "other"];
const SENSITIVITIES = ["public", "internal", "restricted"] as const;
type Sensitivity = (typeof SENSITIVITIES)[number];
const EDITABLE = ["id", "promise", "severity", "owner", "value", "scope"] as const;
const STALE_MINUTES = 15;

type Params = { org: string; project: string; id?: string };
type Req = FastifyRequest<{ Params: Params }>;
export type WithProject = <T>(
  request: Req, scopes: Scope[], work: (client: PoolClient, token: Token, project: string) => Promise<T>,
) => Promise<T>;

export interface ImportLimits {
  /** Max bytes of document text accepted by upload or URL fetch. */
  maxSourceBytes: number;
  /** Max characters of a source that may be sent to a model. */
  maxExtractChars: number;
  /** Extraction jobs an org may start per rolling hour. */
  extractionsPerHour: number;
  /** Queued + running jobs an org may have at once. */
  activePerOrg: number;
  /** Jobs this server process runs at once. */
  concurrency: number;
}

export interface ImportOptions {
  /** Feature flag. Default: env DIVINA_EXTRACTION === "on"; otherwise off. */
  extraction?: "on" | "off";
  /** Default: AnthropicModelClient when ANTHROPIC_API_KEY is set (allowRestricted only if DIVINA_EXTRACTION_ALLOW_RESTRICTED=on). */
  modelClient?: ModelClient;
  /** Tests only; there is no environment or API route to loosen it. */
  fetchPolicy?: FetchPolicy;
  limits?: Partial<ImportLimits>;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  return raw !== undefined && /^\d{1,9}$/.test(raw) && Number(raw) > 0 ? Number(raw) : fallback;
}

function resolveLimits(partial: Partial<ImportLimits> = {}): ImportLimits {
  return {
    maxSourceBytes: partial.maxSourceBytes ?? envInt("DIVINA_SOURCE_MAX_BYTES", 1024 * 1024),
    maxExtractChars: partial.maxExtractChars ?? envInt("DIVINA_EXTRACT_MAX_CHARS", 200_000),
    extractionsPerHour: partial.extractionsPerHour ?? envInt("DIVINA_EXTRACT_PER_HOUR", 20),
    activePerOrg: partial.activePerOrg ?? envInt("DIVINA_EXTRACT_ACTIVE_PER_ORG", 2),
    concurrency: partial.concurrency ?? envInt("DIVINA_EXTRACT_CONCURRENCY", 2),
  };
}

/** In-process FIFO with bounded concurrency. Durable state lives in the `imports` row, not here. */
class JobQueue {
  private active = 0;
  private readonly pending: (() => Promise<void>)[] = [];
  private waiters: (() => void)[] = [];
  readonly inFlight = new Set<string>();

  constructor(private readonly concurrency: number) {}

  add(importId: string, job: () => Promise<void>): void {
    this.inFlight.add(importId);
    this.pending.push(async () => {
      try { await job(); } finally { this.inFlight.delete(importId); }
    });
    this.pump();
  }

  private pump(): void {
    while (this.active < this.concurrency && this.pending.length) {
      const job = this.pending.shift()!;
      this.active++;
      void job().catch(() => undefined).finally(() => {
        this.active--;
        this.pump();
        if (!this.active && !this.pending.length) this.waiters.splice(0).forEach((w) => w());
      });
    }
  }

  idle(): Promise<void> {
    return this.active || this.pending.length ? new Promise((resolve) => this.waiters.push(resolve)) : Promise.resolve();
  }
}

const hex = (value: Buffer | null | undefined) => (value ? value.toString("hex") : null);
const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);
const actorOf = (token: Token) => `token:${token.id}`;
const noControl = (s: string) => !/[\u0000\uD800-\uDFFF]/u.test(s);

function idempotencyKey(request: Req): string | undefined {
  const key = request.headers["idempotency-key"];
  if (key !== undefined && (typeof key !== "string" || !/^[!-~]{1,128}$/.test(key))) {
    invalid("Idempotency-Key must have 1 to 128 visible ASCII characters");
  }
  return key;
}

interface Reply { status: number; body: unknown }

/** Replays a stored response for the same (token, key, request); a different request under the key is a 409. */
async function idempotent(
  client: PoolClient, token: Token, project: string, key: string | undefined, fingerprint: string,
  run: () => Promise<Reply>,
): Promise<Reply> {
  if (key === undefined) return run();
  const requestHash = sha256(fingerprint);
  const ids = [token.org_id, project, token.id, key];
  const inserted = await client.query(`
    insert into idempotency_keys (org_id, project_id, token_id, key, request_hash)
    values ($1, $2, $3, $4, $5) on conflict (project_id, token_id, key) do nothing`, [...ids, requestHash]);
  if (!inserted.rowCount) {
    const { rows: [previous] } = await client.query<{ request_hash: Buffer; response: Reply | null }>(
      `select request_hash, response from idempotency_keys
       where org_id = $1 and project_id = $2 and token_id = $3 and key = $4`, ids);
    if (!previous?.request_hash.equals(requestHash) || !previous.response?.status) {
      throw new Problem(409, "idempotency_conflict", "Idempotency-Key was used with a different request");
    }
    return previous.response;
  }
  const reply = await run();
  await client.query(`update idempotency_keys set response = $5
    where org_id = $1 and project_id = $2 and token_id = $3 and key = $4`, [...ids, JSON.stringify(reply)]);
  return reply;
}

function onlyKeys(body: unknown, allowed: readonly string[], what: string): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== "object" || Array.isArray(body)) invalid(`${what} must be a JSON object`);
  for (const key of Object.keys(body)) {
    if (key === "enforce" || key === "anchors") invalid(`${key} cannot be set through the import pipeline`);
    if (!allowed.includes(key)) invalid(`Unknown field "${key}"`);
  }
  return body as Record<string, unknown>;
}

type Visibility = ReturnType<typeof readVisibility>;
interface SourceInput {
  title: string; kind: SourceKind; sensitivity: Sensitivity; text?: string; url?: string; visibility?: Visibility;
}

async function validateAudience(db: PoolClient, org: string, visibility: Visibility) {
  if (visibility.mode !== "restricted") return;
  const groups = visibility.groupIds ?? [];
  const tokens = visibility.tokenIds ?? [];
  const { rows: [audience] } = await db.query<{ valid: boolean }>(`
    select (select count(*) from groups where org_id = $1 and id = any($2::uuid[])) = cardinality($2::uuid[])
      and (select count(*) from api_tokens where org_id = $1 and id = any($3::uuid[])) = cardinality($3::uuid[]) as valid`,
    [org, groups, tokens]);
  if (!audience?.valid) invalid("Visibility groupIds and tokenIds must belong to the organization");
}

function readSource(body: unknown, limits: ImportLimits): SourceInput {
  const b = onlyKeys(body, ["title", "kind", "sensitivity", "text", "url", "visibility"], "body");
  if (typeof b.title !== "string" || !b.title.trim() || b.title.length > 200 || !noControl(b.title)) {
    invalid("title must be a string of 1 to 200 characters");
  }
  if (typeof b.kind !== "string" || !KINDS.includes(b.kind as SourceKind)) invalid(`kind must be one of ${KINDS.join(", ")}`);
  const sensitivity = b.sensitivity ?? "internal";
  if (typeof sensitivity !== "string" || !SENSITIVITIES.includes(sensitivity as Sensitivity)) {
    invalid("sensitivity must be public, internal or restricted");
  }
  if ((b.text === undefined) === (b.url === undefined)) invalid("Provide exactly one of text or url");
  if (b.text !== undefined) {
    if (typeof b.text !== "string" || !b.text.trim()) invalid("text must be a non-empty string");
    if (!noControl(b.text)) invalid("text cannot contain NUL or unpaired surrogates");
    if (Buffer.byteLength(b.text) > limits.maxSourceBytes) {
      throw new Problem(413, "source_too_large", `Source text exceeds ${limits.maxSourceBytes} bytes`);
    }
  } else {
    if (typeof b.url !== "string" || b.url.length > 2048) invalid("url must be a string of at most 2048 characters");
    if (sensitivity !== "public") invalid("Only public sources can be fetched by URL; upload internal or restricted text");
  }
  return {
    title: b.title.trim(), kind: b.kind as SourceKind, sensitivity: sensitivity as Sensitivity,
    ...(b.visibility !== undefined ? { visibility: readVisibility(b.visibility) } : {}),
    ...(b.text !== undefined ? { text: b.text as string } : { url: b.url as string }),
  };
}

function fetchProblem(error: FetchBlocked): Problem {
  return new Problem(error.code.startsWith("url_") ? 400 : 422, error.code, error.message);
}

const legacyKind = (kind: SourceKind) => (kind === "terms" || kind === "contract" || kind === "policy" ? kind : "other");

interface SourceRow {
  id: string; title: string; import_kind: SourceKind; sensitivity: Sensitivity; uri: string | null;
  sha256: Buffer; version: number; bytes: number; created_at: Date; updated_at: Date;
  visibility: Visibility;
}
const sourceCols = (a = "") =>
  ["id", "title", "import_kind", "sensitivity", "uri", "sha256", "version", "created_at", "updated_at", "visibility"].map((c) => `${a}${c}`)
    .concat(`octet_length(${a}body) as bytes`).join(", ");
const sourceColumns = sourceCols();

function sourceBody(row: SourceRow, change?: string) {
  return {
    id: row.id, title: row.title, kind: row.import_kind, sensitivity: row.sensitivity, url: row.uri,
    sha256: hex(row.sha256), version: row.version, bytes: row.bytes,
    visibility: row.visibility,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), ...(change ? { change } : {}),
  };
}

interface ImportRow {
  id: string; source_document_id: string; status: "queued" | "running" | "ready" | "failed"; extractor: string;
  stats: Record<string, unknown>; error_code: string | null; content_sha256: Buffer | null;
  started_at: Date; finished_at: Date | null;
}
const importCols = (a = "") =>
  ["id", "source_document_id", "status", "extractor", "stats", "error_code", "content_sha256", "started_at", "finished_at"]
    .map((c) => `${a}${c}`).join(", ");
const importColumns = importCols();

function importBody(row: ImportRow, current?: Buffer) {
  return {
    id: row.id, sourceId: row.source_document_id, status: row.status, extractor: row.extractor,
    stats: row.stats, errorCode: row.error_code, startedAt: iso(row.started_at), finishedAt: iso(row.finished_at),
    ...(current && row.content_sha256 ? { sourceChangedSince: !row.content_sha256.equals(current) } : {}),
  };
}

interface CandidateRow {
  id: string; import_id: string; state: string; proposed: Record<string, unknown>; locator: string | null;
  quote: string; quote_start: number; quote_end: number; confidence: string; rationale: string;
  adjustments: string[]; edited_by: string | null; resolved_by_actor: string | null; resolved_at: Date | null;
  reject_reason: string | null; slug: string | null; source_document_id: string; created_at: Date;
}
const candidateColumns = `c.id, c.import_id, c.state, c.proposed, c.locator, c.quote, c.quote_start, c.quote_end,
  c.confidence, c.rationale, c.adjustments, c.edited_by, c.resolved_by_actor, c.resolved_at, c.reject_reason,
  c.source_document_id, c.created_at,
  (select p.slug from promises p where p.org_id = c.org_id and p.id = c.resulting_promise_id) as slug`;

function candidateBody(row: CandidateRow) {
  return {
    id: row.id, importId: row.import_id, sourceId: row.source_document_id, state: row.state,
    proposed: row.proposed, quote: row.quote,
    quoteLocation: { start: row.quote_start, end: row.quote_end, ...(row.locator ? { locator: row.locator } : {}) },
    confidence: Number(row.confidence), rationale: row.rationale, adjustments: row.adjustments,
    edited: row.edited_by !== null, editedBy: row.edited_by,
    resolvedBy: row.resolved_by_actor, resolvedAt: iso(row.resolved_at), rejectReason: row.reject_reason,
    promiseId: row.slug,
  };
}

/** Apply reviewer edits to a proposal and validate the result as a publishable PromiseRecord (no enforce, no anchors). */
function applyEdits(proposed: Record<string, unknown>, edits: Record<string, unknown>): PromiseRecord {
  const merged: Record<string, unknown> = { ...proposed };
  for (const key of EDITABLE) {
    if (!(key in edits)) continue;
    if (edits[key] === null) delete merged[key];
    else merged[key] = edits[key];
  }
  if (merged.promise === undefined || merged.severity === undefined) invalid("promise and severity cannot be removed");
  const record = readRecord(merged);
  if (record.enforce !== undefined || record.anchors !== undefined) invalid("Imported promises cannot carry enforce or anchors");
  return record;
}

export interface ConnectorImports {
  store(db: PoolClient, scope: { org: string; project: string; connector: string; actor: string },
    document: ConnectorDocument): Promise<{ enqueue?: () => void } | undefined>;
}

export function registerImports(
  app: FastifyInstance, pool: Pool, limiter: TokenLimiter, withProject: WithProject, options: ImportOptions = {},
): ConnectorImports {
  const limits = resolveLimits(options.limits);
  const extraction = options.extraction ?? (process.env.DIVINA_EXTRACTION === "on" ? "on" : "off");
  const fetchPolicy: FetchPolicy = { maxBytes: limits.maxSourceBytes, ...options.fetchPolicy };
  const queue = new JobQueue(limits.concurrency);
  let client: ModelClient | undefined = options.modelClient;
  const modelClient = (): ModelClient | undefined => {
    if (client) return client;
    if (!process.env.ANTHROPIC_API_KEY) return undefined;
    client = new AnthropicModelClient({ allowRestricted: process.env.DIVINA_EXTRACTION_ALLOW_RESTRICTED === "on" });
    return client;
  };
  // Let running jobs finish before the pool is closed.
  app.addHook("onClose", async () => { await queue.idle(); });

  const sourceRoute = `${projectRoute}/sources`;
  const enqueue = (org: string, row: ImportRow, model: ModelClient) =>
    queue.add(row.id, () => runExtraction(pool, org, row.id, model, app));

  async function recoverInterruptedImports(db: PoolClient, org: string) {
    await db.query("select pg_advisory_xact_lock(hashtextextended('document-extraction:' || $1, 0))", [org]);
    await db.query(`
      update imports set status = 'failed', error_code = 'interrupted', finished_at = statement_timestamp()
      where org_id = $1 and status in ('queued', 'running') and started_at < statement_timestamp() - make_interval(mins => $3)
        and not (id = any($2::uuid[]))`, [org, [...queue.inFlight], STALE_MINUTES]);
  }

  async function checkExtractionBudget(db: PoolClient, org: string) {
    const { rows: [load] } = await db.query<{ recent: number; active: number; retry: number | null }>(`
      select count(*) filter (where started_at > statement_timestamp() - interval '1 hour')::int as recent,
             count(*) filter (where status in ('queued', 'running'))::int as active,
             ceil(extract(epoch from (min(started_at) filter (where started_at > statement_timestamp() - interval '1 hour')
               + interval '1 hour' - statement_timestamp())))::int as retry
      from imports where org_id = $1 and extractor <> 'connector'`, [org]);
    if (load!.active >= limits.activePerOrg) {
      throw new Problem(429, "extraction_busy", "This organization already has the maximum number of extraction jobs running", { "retry-after": "30" });
    }
    if (load!.recent >= limits.extractionsPerHour) {
      throw new Problem(429, "extraction_rate_limited", "Hourly extraction limit reached for this organization",
        { "retry-after": String(Math.max(1, load!.retry ?? 60)) });
    }
  }

  function checkExtractionSource(source: { sensitivity: Sensitivity; chars: number }, model: ModelClient) {
    if (source.sensitivity === "restricted" && model.allowRestricted !== true) {
      throw new Problem(403, "restricted_not_allowed",
        "This source is restricted and the configured model client is not allowed to receive restricted documents");
    }
    if (source.chars > limits.maxExtractChars) {
      throw new Problem(413, "source_too_large_for_extraction", `Source exceeds ${limits.maxExtractChars} characters`);
    }
  }

  async function createImport(db: PoolClient, org: string, project: string, source: string, hash: Buffer,
    actor: string, model: ModelClient | undefined, errorCode: string | null) {
    const { rows: [row] } = await db.query<ImportRow>(`
      insert into imports (org_id, project_id, source_document_id, extractor, status, content_sha256, requested_by,
        error_code, finished_at)
      values ($1, $2, $3, $4, $5, $6, $7, $8::text, case when $8::text is not null then statement_timestamp() end)
      returning ${importColumns}`, [org, project, source, model && !errorCode ? `model:${model.id}` : "connector",
      errorCode ? "failed" : "queued", hash, actor, errorCode]);
    return row!;
  }

  // ------------------------------------------------------------------ sources

  app.post<{ Params: Params }>(sourceRoute, { bodyLimit: limits.maxSourceBytes + 64 * 1024 }, async (request, reply) => {
    await withProject(request, SCOPES, async () => undefined); // authenticate and authorise before any fetch
    const input = readSource(request.body, limits);
    const key = idempotencyKey(request);
    let text = input.text;
    let uri: string | null = null;
    if (input.url !== undefined) {
      try {
        const doc = await fetchPublicDocument(input.url, fetchPolicy);
        text = doc.text;
        uri = doc.finalUrl;
      } catch (error) {
        if (error instanceof FetchBlocked) throw fetchProblem(error);
        throw new Problem(422, "fetch_failed", "Fetching the document failed");
      }
      if (!text!.trim()) throw new Problem(422, "fetch_empty", "The document has no text");
      if (Buffer.byteLength(text!) > limits.maxSourceBytes) {
        throw new Problem(413, "source_too_large", `Source text exceeds ${limits.maxSourceBytes} bytes`);
      }
    }
    const digest = createHash("sha256").update(text!).digest();
    const result = await withProject(request, SCOPES, async (db, token, project) => {
      const { rows: [existing] } = await db.query<SourceRow & { visible: boolean }>(
        `select ${sourceColumns}, source_is_visible(org_id, id, $2) as visible
         from source_documents where org_id = $1 and project_id = $2 and title = $3
           and connector_id is null for update`,
        [token.org_id, project, input.title]);
      if (existing && !existing.visible) throw sourceNotFound();
      const fingerprint = ["source", input.title, input.kind, input.sensitivity, digest.toString("hex")];
      if (input.visibility) fingerprint.push(JSON.stringify(input.visibility));
      return idempotent(db, token, project, key, JSON.stringify(fingerprint), async () => {
        if (!existing) {
          const visibility = input.visibility ?? { mode: "org-wide" };
          await validateAudience(db, token.org_id, visibility);
          const { rows: [row] } = await db.query<SourceRow>(`
            insert into source_documents (org_id, project_id, title, kind, import_kind, uri, sha256, sensitivity, body, created_by, visibility)
            values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            returning ${sourceColumns}`,
            [token.org_id, project, input.title, legacyKind(input.kind), input.kind, uri, digest, input.sensitivity, text, actorOf(token), visibility]);
          return { status: 201, body: sourceBody(row!, "created") };
        }
        if (existing.import_kind !== input.kind || existing.sensitivity !== input.sensitivity) {
          throw new Problem(409, "source_metadata_mismatch", "A source with this title exists with a different kind or sensitivity");
        }
        if (input.visibility && !isDeepStrictEqual(input.visibility, existing.visibility)) {
          throw new Problem(409, "source_metadata_mismatch", "This source already has a different visibility setting");
        }
        if (existing.sha256.equals(digest)) return { status: 200, body: sourceBody(existing, "unchanged") };
        const { rows: [row] } = await db.query<SourceRow>(`
          update source_documents set body = $4, sha256 = $5, uri = $6, version = version + 1, updated_at = statement_timestamp()
          where org_id = $1 and project_id = $2 and id = $3 returning ${sourceColumns}`,
          [token.org_id, project, existing.id, text, digest, uri]);
        return { status: 200, body: { ...sourceBody(row!, "updated"), previousSha256: hex(existing.sha256) } };
      });
    });
    return reply.code(result.status).header("cache-control", "no-store").send(result.body);
  });

  app.get<{ Params: Params }>(sourceRoute, async (request, reply) => {
    const items = await withProject(request, SCOPES, async (db, token, project) => {
      const { rows } = await db.query<SourceRow & { import_id: string | null; import_status: string | null }>(`
        select ${sourceCols("s.")},
          i.id as import_id, i.status as import_status
        from source_documents s
        left join lateral (select id, status from imports where org_id = s.org_id and source_document_id = s.id
          order by started_at desc limit 1) i on true
        where s.org_id = $1 and s.project_id = $2 and source_is_visible(s.org_id, s.id, $2)
        order by s.title limit 200`, [token.org_id, project]);
      return rows.map((r) => ({ ...sourceBody(r), latestImport: r.import_id ? { id: r.import_id, status: r.import_status } : null }));
    });
    return reply.header("cache-control", "no-store").send({ items });
  });

  app.get<{ Params: Params }>(`${sourceRoute}/:id`, async (request, reply) => {
    const body = await withProject(request, SCOPES, async (db, token, project) => {
      const { rows: [row] } = await db.query<SourceRow>(
        `select ${sourceColumns} from source_documents where org_id = $1 and project_id = $2 and id = $3
          and source_is_visible(org_id, id, $2)`,
        [token.org_id, project, uuidParam(request)]);
      if (!row) throw sourceNotFound();
      return sourceBody(row);
    });
    return reply.header("cache-control", "no-store").send(body);
  });

  app.patch<{ Params: Params }>(`${sourceRoute}/:id/visibility`, async (request, reply) => {
    const body = await transaction(pool, async (db) => {
      const human = await authenticateHuman(db, request, request.params.org, limiter);
      requireAdmin(human);
      if (!PROJECT_SLUG.test(request.params.project)) invalid("project must be a valid project slug");
      const sourceId = uuidParam(request);
      const visibility = readVisibility(onlyKeys(request.body, ["visibility"], "body").visibility);
      await validateAudience(db, human.orgId, visibility);
      await setAuditActor(db, `user:${human.userId}`);
      const updated = await db.query(`
        update source_documents s set visibility = $4 from projects p
        where s.org_id = $1 and p.org_id = s.org_id and p.id = s.project_id and p.slug = $2 and s.id = $3`,
      [human.orgId, request.params.project, sourceId, visibility]);
      if (!updated.rowCount) throw sourceNotFound();
      return { id: sourceId, visibility };
    });
    return reply.header("cache-control", "no-store").send(body);
  });

  // ------------------------------------------------------------------ extraction

  app.post<{ Params: Params }>(`${sourceRoute}/:id/extract`, async (request, reply) => {
    const key = idempotencyKey(request);
    onlyKeys(request.body, [], "body");
    const outcome = await withProject(request, SCOPES, async (db, token, project) => {
      // Authenticated before the flag is revealed, so configuration is not visible to anonymous callers.
      if (extraction !== "on") {
        throw new Problem(503, "extraction_unavailable", "Document extraction is switched off (DIVINA_EXTRACTION is not \"on\")");
      }
      const model = modelClient();
      if (!model) {
        throw new Problem(503, "extraction_unavailable", "No model client is configured (set ANTHROPIC_API_KEY)");
      }
      await recoverInterruptedImports(db, token.org_id);
      const sourceId = uuidParam(request);
      const { rows: [source] } = await db.query<{
        id: string; sensitivity: Sensitivity; sha256: Buffer; chars: number;
      }>(`select id, sensitivity, sha256, char_length(body) as chars from source_documents
          where org_id = $1 and project_id = $2 and id = $3 and source_is_visible(org_id, id, $2)
          for update`, [token.org_id, project, sourceId]);
      if (!source) throw sourceNotFound();

      let pending: ImportRow | undefined;
      const reply = await idempotent(db, token, project, key, JSON.stringify(["extract", sourceId, hex(source.sha256)]), async () => {
        checkExtractionSource(source, model);
        const { rows: [same] } = await db.query<ImportRow>(`
          select ${importColumns} from imports
          where org_id = $1 and source_document_id = $2 and status in ('queued', 'running', 'ready')
          order by started_at desc limit 1`, [token.org_id, sourceId]);
        // Only the newest import can be reused: older ones may have been superseded if the text moved away and back.
        if (same?.content_sha256?.equals(source.sha256)) {
          return { status: same.status === "ready" ? 200 : 202, body: { import: importBody(same, source.sha256), reused: true } };
        }
        await checkExtractionBudget(db, token.org_id);
        pending = await createImport(db, token.org_id, project, sourceId, source.sha256, actorOf(token), model, null);
        return { status: 202, body: { import: importBody(pending, source.sha256), reused: false } };
      });
      return { reply, pending, org: token.org_id, model };
    });
    if (outcome.pending) enqueue(outcome.org, outcome.pending, outcome.model);
    return reply.code(outcome.reply.status).header("cache-control", "no-store")
      .header("location", `/v1/orgs/${request.params.org}/projects/${request.params.project}/imports/${(outcome.reply.body as { import: { id: string } }).import.id}`)
      .send(outcome.reply.body);
  });

  app.get<{ Params: Params }>(`${projectRoute}/imports/:id`, async (request, reply) => {
    const body = await withProject(request, SCOPES, async (db, token, project) => {
      const { rows: [row] } = await db.query<ImportRow & { current: Buffer }>(`
        select ${importCols("i.")},
          s.sha256 as current from imports i join source_documents s on s.org_id = i.org_id and s.id = i.source_document_id
        where i.org_id = $1 and i.project_id = $2 and i.id = $3 and source_is_visible(s.org_id, s.id, $2)`,
      [token.org_id, project, uuidParam(request)]);
      if (!row) throw new Problem(404, "import_not_found", "Import not found in this project");
      return importBody(row, row.current);
    });
    return reply.header("cache-control", "no-store").send(body);
  });

  // ------------------------------------------------------------------ review

  app.get<{ Params: Params }>(`${sourceRoute}/:id/candidates`, async (request, reply) => {
    const body = await withProject(request, SCOPES, async (db, token, project) => {
      const query = request.query as Record<string, unknown>;
      for (const [name, value] of Object.entries(query)) {
        if (!["state", "limit"].includes(name) || typeof value !== "string") invalid(`Unknown or repeated query parameter "${name}"`);
      }
      const state = (query.state as string | undefined) ?? "proposed";
      if (!["proposed", "confirmed", "rejected", "superseded", "all"].includes(state)) invalid("state is invalid");
      const limit = query.limit === undefined ? 100 : Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) invalid("limit must be an integer from 1 to 200");
      const sourceId = uuidParam(request);
      const { rows: [source] } = await db.query(`select 1 from source_documents
        where org_id = $1 and project_id = $2 and id = $3 and source_is_visible(org_id, id, $2)`,
        [token.org_id, project, sourceId]);
      if (!source) throw sourceNotFound();
      const { rows } = await db.query<CandidateRow>(`
        select ${candidateColumns} from import_candidates c
        where c.org_id = $1 and c.project_id = $2 and c.source_document_id = $3 and ($4 = 'all' or c.state = $4)
          and promise_is_visible(c.org_id, c.resulting_promise_id, $2)
        order by c.quote_start, c.id limit $5`, [token.org_id, project, sourceId, state, limit]);
      const { rows: omitted } = await db.query<{ quote: string; reason: string; locator: string | null; quote_start: number; quote_end: number }>(`
        select u.quote, u.reason, u.locator, u.quote_start, u.quote_end from import_unconverted u
        where u.org_id = $1 and u.import_id = (select i.id from imports i where i.org_id = $1 and i.source_document_id = $2
          and i.project_id = $3 and i.status = 'ready' order by i.started_at desc limit 1)
        order by u.quote_start`, [token.org_id, sourceId, project]);
      return {
        items: rows.map(candidateBody),
        unconverted: omitted.map((u) => ({
          quote: u.quote, reason: u.reason, quoteLocation: { start: u.quote_start, end: u.quote_end, ...(u.locator ? { locator: u.locator } : {}) },
        })),
      };
    });
    return reply.header("cache-control", "no-store").send(body);
  });

  async function loadCandidate(db: PoolClient, token: Token, project: string, id: string): Promise<CandidateRow> {
    const { rows: [row] } = await db.query<CandidateRow>(`
      select ${candidateColumns} from import_candidates c
      where c.org_id = $1 and c.project_id = $2 and c.id = $3 and source_is_visible(c.org_id, c.source_document_id, $2)
        and promise_is_visible(c.org_id, c.resulting_promise_id, $2)
      for update of c`, [token.org_id, project, id]);
    if (!row) throw new Problem(404, "candidate_not_found", "Candidate not found in this project");
    return row;
  }

  app.patch<{ Params: Params }>(`${projectRoute}/candidates/:id`, async (request, reply) => {
    const body = await withProject(request, SCOPES, async (db, token, project) => {
      const edits = onlyKeys(request.body, EDITABLE, "body");
      if (!Object.keys(edits).length) invalid("Provide at least one field to edit");
      const row = await loadCandidate(db, token, project, uuidParam(request));
      if (row.state !== "proposed") throw new Problem(409, "candidate_not_editable", `Candidate is ${row.state}`);
      const record = applyEdits(row.proposed, edits);
      await setAuditActor(db, actorOf(token));
      await db.query(`update import_candidates set proposed = $4, edited_by = $5
        where org_id = $1 and project_id = $2 and id = $3`, [token.org_id, project, row.id, JSON.stringify(record), actorOf(token)]);
      return candidateBody((await loadCandidate(db, token, project, row.id)));
    });
    return reply.header("cache-control", "no-store").send(body);
  });

  app.post<{ Params: Params }>(`${projectRoute}/candidates/:id/confirm`, async (request, reply) => {
    const key = idempotencyKey(request);
    const result = await withProject(request, SCOPES, async (db, token, project) => {
      const edits = onlyKeys(request.body, EDITABLE, "body");
      const id = uuidParam(request);
      const row = await loadCandidate(db, token, project, id);
      return idempotent(db, token, project, key, JSON.stringify(["confirm", id, edits]), async () => {
        if (row.state === "confirmed") {
          // Retrying a confirm is safe: it never writes a second promise.
          return { status: 200, body: { candidate: candidateBody(row), promise: await getPromise(db, project, row.slug!), replay: true } };
        }
        if (row.state !== "proposed") throw new Problem(409, "candidate_not_confirmable", `Candidate is ${row.state}`);
        const record = applyEdits(row.proposed, edits);
        // Same code path as the admin publish. origin 'import'; no enforce and no anchors, so the promise is listed
        // but not code-enforced until anchors are confirmed in the repo (design 4.2, 11.2).
        const promise = await writePromise(db, token, project, record, true, undefined, "import");
        const { rows: [created] } = await db.query<{ id: string }>(
          "select id from promises where org_id = $1 and slug = $2", [token.org_id, record.id]);
        await db.query(`
          insert into promise_sources (org_id, promise_id, rev, source_document_id, locator, quote, quote_start, quote_end)
          values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [token.org_id, created!.id, promise.meta.rev, row.source_document_id, row.locator ?? "", row.quote, row.quote_start, row.quote_end]);
        await db.query(`
          update import_candidates set state = 'confirmed', proposed = $4, resolved_by_actor = $5,
            resolved_at = statement_timestamp(), resulting_promise_id = $6,
            edited_by = case when $7 then $5 else edited_by end
          where org_id = $1 and project_id = $2 and id = $3`,
          [token.org_id, project, row.id, JSON.stringify(record), actorOf(token), created!.id, Object.keys(edits).length > 0]);
        return {
          status: 201,
          body: { candidate: candidateBody(await loadCandidate(db, token, project, row.id)), promise: await getPromise(db, project, record.id), replay: false },
        };
      });
    });
    return reply.code(result.status).header("cache-control", "no-store").send(result.body);
  });

  app.post<{ Params: Params }>(`${projectRoute}/candidates/:id/reject`, async (request, reply) => {
    const key = idempotencyKey(request);
    const result = await withProject(request, SCOPES, async (db, token, project) => {
      const b = onlyKeys(request.body, ["reason"], "body");
      if (typeof b.reason !== "string" || !b.reason.trim() || b.reason.length > 500 || !noControl(b.reason)) {
        invalid("reason must be a string of 1 to 500 characters");
      }
      const id = uuidParam(request);
      const row = await loadCandidate(db, token, project, id);
      return idempotent(db, token, project, key, JSON.stringify(["reject", id, b.reason]), async () => {
        if (row.state === "rejected") return { status: 200, body: { candidate: candidateBody(row), replay: true } };
        if (row.state !== "proposed") throw new Problem(409, "candidate_not_rejectable", `Candidate is ${row.state}`);
        await setAuditActor(db, actorOf(token));
        await db.query(`
          update import_candidates set state = 'rejected', reject_reason = $4, resolved_by_actor = $5, resolved_at = statement_timestamp()
          where org_id = $1 and project_id = $2 and id = $3`, [token.org_id, project, row.id, (b.reason as string).trim(), actorOf(token)]);
        return { status: 200, body: { candidate: candidateBody(await loadCandidate(db, token, project, row.id)), replay: false } };
      });
    });
    return reply.code(result.status).header("cache-control", "no-store").send(result.body);
  });
  return {
    async store(db, { org, project, connector, actor }, document) {
      if (!document.externalId || !noControl(document.externalId) || !noControl(document.title) || !noControl(document.text)) {
        throw new ConnectorError("invalid_response", "Connector document violates source limits");
      }
      const title = Array.from(document.title.trim() || "Untitled").slice(0, 200).join("");
      const hash = createHash("sha256").update(document.text).digest();
      const model = extraction === "on" ? modelClient() : undefined;
      if (model?.allowRestricted) await recoverInterruptedImports(db, org);
      const { rows: [source] } = await db.query<{ id: string; chars: number }>(`
        insert into source_documents
          (org_id, project_id, connector_id, external_id, title, kind, import_kind, uri, sha256, sensitivity, body, created_by)
        values ($1, $2, $3, $4, $5, 'other', 'other', $6, $7, 'restricted', $8, $9)
        on conflict (org_id, project_id, connector_id, external_id) where connector_id is not null do update
        set title = excluded.title, body = excluded.body, sha256 = excluded.sha256, uri = excluded.uri,
          version = source_documents.version + 1, updated_at = statement_timestamp()
        where source_documents.sha256 is distinct from excluded.sha256
        returning id, char_length(body) as chars`, [org, project, connector, document.externalId, title,
        document.url ?? null, hash, document.text, actor]);
      if (!source) return;

      let errorCode: string | null = model ? null : "extraction_unavailable";
      if (model) {
        try {
          checkExtractionSource({ ...source, sensitivity: "restricted" }, model);
          await checkExtractionBudget(db, org);
        } catch (error) {
          if (!(error instanceof Problem)) throw error;
          errorCode = error.code;
        }
      }
      const row = await createImport(db, org, project, source.id, hash, actor, model, errorCode);
      return model && !errorCode ? { enqueue: () => enqueue(org, row, model) } : {};
    },
  };
}

function sourceNotFound() {
  return new Problem(404, "source_not_found", "Source not found in this project");
}

function uuidParam(request: Req): string {
  const id = request.params.id;
  if (!id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) invalid("id must be a UUID");
  return id;
}

/** Runs one extraction. Never throws; records the outcome on the import row. Logs ids and codes only. */
async function runExtraction(pool: Pool, org: string, importId: string, model: ModelClient, app: FastifyInstance): Promise<void> {
  const fail = async (code: string) => {
    try {
      await transaction(pool, async (db) => {
        await setTenant(db, org);
        await db.query(`update imports set status = 'failed', error_code = $3, finished_at = statement_timestamp()
          where org_id = $1 and id = $2 and status in ('queued', 'running')`, [org, importId, code]);
      });
    } catch {
      app.log.error({ importId }, "could not record extraction failure");
    }
  };
  try {
    const job = await transaction(pool, async (db) => {
      await setTenant(db, org);
      const { rows: [started] } = await db.query<{ source_document_id: string; content_sha256: Buffer; requested_by: string }>(`
        update imports set status = 'running' where org_id = $1 and id = $2 and status = 'queued'
        returning source_document_id, content_sha256, requested_by`, [org, importId]);
      if (!started) return undefined;
      await setSourceReader(db, started.requested_by);
      const { rows: [source] } = await db.query<{
        id: string; title: string; import_kind: SourceKind; sensitivity: Sensitivity; uri: string | null; body: string; project_id: string; sha256: Buffer;
      }>(`select s.id, s.title, s.import_kind, s.sensitivity, s.uri, s.body, s.project_id, s.sha256
          from source_documents s where s.org_id = $1 and s.id = $2
            and source_is_visible(s.org_id, s.id, s.project_id)
            and ((s.connector_id is not null and $3 like 'system:connector-%')
              or exists (select from api_tokens t where t.org_id = s.org_id
                and 'token:' || t.id = $3 and t.revoked_at is null and t.expires_at > statement_timestamp()
                and (t.project_ids is null or s.project_id = any(t.project_ids))
                and t.scopes @> array['admin', 'promises:write']))`, [org, started.source_document_id, started.requested_by]);
      return source && source.sha256.equals(started.content_sha256) ? source : null;
    });
    if (job === undefined) return;
    if (job === null) return await fail("source_changed");

    const result = await extractCandidates({
      id: job.id, kind: job.import_kind, title: job.title, text: job.body, sensitivity: job.sensitivity,
      ...(job.uri ? { url: job.uri } : {}),
    }, model);

    await transaction(pool, async (db) => {
      await setTenant(db, org);
      // A source edited while the model ran would make the stored offsets wrong: refuse to store them.
      const { rows: [now] } = await db.query<{ sha256: Buffer }>("select sha256 from source_documents where org_id = $1 and id = $2 for share", [org, job.id]);
      if (!now?.sha256.equals(job.sha256)) {
        await db.query(`update imports set status = 'failed', error_code = 'source_changed', finished_at = statement_timestamp()
          where org_id = $1 and id = $2`, [org, importId]);
        return;
      }
      // Clauses that left the document can no longer be confirmed.
      await db.query(`
        update import_candidates set state = 'superseded'
        where org_id = $1 and source_document_id = $2 and state = 'proposed'
          and position(quote in $3) = 0`, [org, job.id, job.body]);
      const known = new Set((await db.query<{ quote_hash: Buffer }>(`
        select quote_hash from import_candidates where org_id = $1 and source_document_id = $2 and state <> 'superseded'`,
        [org, job.id])).rows.map((r) => r.quote_hash.toString("hex")));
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
          [org, importId, job.id, job.project_id, JSON.stringify(proposed), c.quoteLocation.locator ?? null, c.quote,
            c.quoteLocation.start, c.quoteLocation.end, quoteHash, c.confidence, c.rationale, JSON.stringify(c.adjustments ?? [])]);
        stored++;
      }
      for (const u of result.unconverted) {
        await db.query(`
          insert into import_unconverted (org_id, import_id, source_document_id, quote, reason, locator, quote_start, quote_end)
          values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [org, importId, job.id, u.quote, u.reason, u.quoteLocation?.locator ?? null, u.quoteLocation?.start ?? null, u.quoteLocation?.end ?? null]);
      }
      const rejected: Record<string, number> = {};
      for (const r of result.rejected) rejected[r.reason] = (rejected[r.reason] ?? 0) + 1;
      const stats = {
        chunks: result.chunks, candidates: stored, unconverted: result.unconverted.length,
        skippedKnown: skipped, rejected, droppedFields: result.droppedFields,
      };
      await db.query(`update imports set status = 'ready', stats = $3, finished_at = statement_timestamp()
        where org_id = $1 and id = $2`, [org, importId, JSON.stringify(stats)]);
    });
  } catch (error) {
    app.log.error({ importId }, "extraction failed");
    await fail(error instanceof RestrictedDocumentError ? "restricted_not_allowed" : "extraction_failed");
  }
}
