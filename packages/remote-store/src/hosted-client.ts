import { randomUUID } from "node:crypto";
import type { Anchors, PromiseRecord } from "@getdivina/spec";
import { orgUrl, projectPath, type HostedConnection } from "./http.js";
import {
  HostedError, HostedHttp, anchorRevisionHeader, baseHashHeader, invalidRequest, mediaType, type WriteOptions,
} from "./hosted-http.js";
import {
  decodeAccountImport, decodeAnchorUpdate, decodeApproval, decodeAudit, decodeAuditVerification, decodeConfigured,
  decodeCounts, decodeDecisionDetail, decodeDecisionStatus, decodeExceptions, decodeFinding, decodeHostedPromise, decodeImpact,
  decodeMarkdown, decodeRemovedRoute, decodeRouting, decodeRoutingList, decodeSyncImport, page,
  type AccountImport, type AnchorUpdate, type Approval, type ApprovalRouting, type ApprovalState, type AuditEvent,
  type AuditVerification, type DecisionDetail, type DecisionStatus, type ExceptionLookup, type Finding, type FindingReason, type FindingSeverity,
  type FindingVia, type HostedPage, type HostedPromise, type HostedPromiseDetail, type Impact, type ImpactCounts,
  type ProposedChange, type RemovedApprovalRoute, type SyncImportResult, type WebhookConfigured,
} from "./hosted-responses.js";

export type HostedClientOptions = HostedConnection;

export interface FindingRequest {
  repo: string;
  prRef?: string;
  ref?: string;
  headSha?: string;
  via: FindingVia;
  severity: FindingSeverity;
  /** Describe the outcome in business terms. */
  verdict?: string;
  matches: readonly { promiseId: string; reasons: readonly FindingReason[] }[];
}

export interface DecisionRequest {
  kind?: "promise_change" | "exception";
  promiseId: string;
  findingId?: string;
  /** Describe the conflict in business terms. */
  summary: string;
  prUrl: string;
  proposedChange?: ProposedChange;
}

export type DecisionInput =
  | { decision: "approve"; note: string; source: string }
  | { decision: "reject"; note: string }
  | { decision: "exception"; note: string; expiresAt: string };

export interface ImpactRequest {
  promiseIds: readonly string[];
  proposed?: Record<string, NonNullable<PromiseRecord["value"]>>;
}

export interface PromiseFilters {
  cursor?: string;
  limit?: number;
  owner?: string;
  severity?: PromiseRecord["severity"];
  updatedSince?: string;
}

export interface FindingFilters {
  cursor?: string;
  limit?: number;
  repo?: string;
  prRef?: string;
  ref?: string;
  severity?: FindingSeverity;
  promise?: string;
}

export interface DecisionFilters {
  cursor?: string;
  status?: ApprovalState;
  group?: string;
  /** Omitted: promise_change and exception only (the server's default). `all` includes repo_edit. */
  kind?: "promise_change" | "exception" | "repo_edit" | "all";
}

export interface ApprovalRoutingInput {
  owner: string | null;
  groupId?: string | null;
  requiredDecisions?: 1 | 2;
  webhookUrl?: string | null;
}

export interface PromiseExport {
  markdown: string;
  baseHash: string;
}

export interface SyncWriteOptions extends WriteOptions {
  repoSha?: string;
  confirmedBy?: string;
}

type Decoder<T> = (value: unknown) => T;
type HttpRequest = Parameters<HostedHttp["request"]>[1];
const slugPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const hashPattern = /^[a-f0-9]{64}$/;

function slug(value: string): string {
  if (typeof value !== "string" || !slugPattern.test(value)) invalidRequest("Expected a promise slug of at most 128 characters");
  return value;
}

function uuid(value: string): string {
  if (typeof value !== "string" || !uuidPattern.test(value)) invalidRequest("Expected a UUID");
  return value;
}

function promiseIds(ids: readonly string[], allowEmpty = false): readonly string[] {
  if ((!allowEmpty && ids.length === 0) || ids.length > 100 || new Set(ids).size !== ids.length) {
    invalidRequest("Provide up to 100 distinct promise slugs");
  }
  return ids.map(slug);
}

function text(value: string | undefined, field: string, max: number, bytes = false): string | undefined {
  if (value !== undefined && (typeof value !== "string" || (bytes ? Buffer.byteLength(value) : value.length) > max)) {
    invalidRequest(field + " must be at most " + max + (bytes ? " UTF-8 bytes" : " characters"));
  }
  return value;
}

function businessText(value: string | undefined, field: string, max: number, singleLine = false) {
  const bounded = text(value, field, max, singleLine);
  if (bounded !== undefined && ((singleLine && /[\r\n]/.test(bounded)) ||
      /^[ \t]*(?:diff --git |@@ [-+]|(?:---|\+\+\+) [ab]\/)/m.test(bounded))) {
    invalidRequest(field + " must contain business text");
  }
  return bounded;
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return invalidRequest("Request body must be JSON-serializable");
  }
}

function query(path: string, params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  return search.size ? path + "?" + search : path;
}

function serializeAnchors(anchors: Anchors | null | undefined) {
  if (anchors == null) return anchors;
  const { files, symbols, keys, literals, ignore, confirmed, comments, headings } = anchors;
  return { files, symbols, keys, literals, ignore, confirmed, comments, headings };
}

function serializeRecord(record: PromiseRecord) {
  const { id, promise, source, severity, value, scope, owner, enforce, anchors } = record;
  return { id: slug(id), promise, source, severity, value, scope, owner, enforce, anchors: serializeAnchors(anchors) };
}

function provenance(options: SyncWriteOptions) {
  return { repoSha: text(options.repoSha, "repoSha", 64), confirmedBy: text(options.confirmedBy, "confirmedBy", 256) };
}

// Walk CSV fields in order, honoring quoting and doubled quotes without
// rewriting bytes that the server uses for idempotency.
function csvRows(csv: string, visit: (row: readonly string[]) => void, invalid: () => never) {
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/y;
  let row: string[] = [];
  let offset = csv.startsWith("\uFEFF") ? 1 : 0;
  while (offset < csv.length || row.length > 0) {
    field.lastIndex = offset;
    const match = field.exec(csv);
    if (!match) invalid();
    offset = field.lastIndex;
    row.push(match[1]?.replaceAll('""', '"') ?? match[2]!);
    if (match[3] !== ",") {
      visit(row);
      row = [];
    }
  }
}

function decodeAuditCsv(csv: string, headers: Headers): string {
  const header = "orgId,seq,at,actorKind,actorId,action,subjectKind,subjectId,data,prevHash,hash,canonical";
  const invalid = (): never => { throw new Error("Invalid audit CSV"); };
  if (mediaType(headers) !== "text/csv" || !csv.startsWith(header + "\r\n")) invalid();
  csvRows(csv, (row) => { if (row.length !== 12) invalid(); }, invalid);
  return csv;
}

/** Hosted project and organization operations using Node's built-in fetch. */
export class HostedClient {
  readonly #org: URL;
  readonly #project: string;
  readonly #projectPath: string;
  readonly #http: HostedHttp;

  constructor(options: HostedClientOptions) {
    if (!URL.canParse(options.url)) invalidRequest("Divina remote URL must use HTTPS");
    try {
      this.#org = orgUrl(options);
    } catch (error) {
      // orgUrl reports only fixed validation messages.
      invalidRequest(error instanceof URIError ? "Invalid org or project encoding" : (error as Error).message);
    }
    if (!/^[\x21-\x7e]+$/.test(options.token)) invalidRequest("Divina bearer token must contain visible ASCII characters");
    const timeout = options.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
      invalidRequest("timeoutMs must be an integer from 1 to 2147483647");
    }
    this.#project = options.project;
    this.#projectPath = projectPath(options.project);
    this.#http = new HostedHttp(options.token, timeout);
  }

  async listPromises(filters: PromiseFilters = {}): Promise<HostedPage<HostedPromise>> {
    const { cursor, limit, owner, severity, updatedSince } = filters;
    const path = query(this.#projectPath + "/promises", { limit, cursor: text(cursor, "cursor", 171), owner, severity, updated_since: updatedSince });
    return this.#json(path, page(decodeHostedPromise));
  }

  async getPromise(id: string): Promise<HostedPromiseDetail> {
    return this.#http.request(this.#url(this.#projectPath + "/promises/" + slug(id)), { accept: "application/json" },
      (body, headers) => {
        const anchorRevision = anchorRevisionHeader(headers.get("X-Divina-Anchor-Revision"));
        const record = this.#decodeJson(body, headers, decodeHostedPromise);
        if (anchorRevision === undefined || record.id !== id) throw new Error("Invalid promise detail");
        return { ...record, anchorRevision };
      });
  }

  async publishPromise(record: PromiseRecord, options: WriteOptions = {}): Promise<HostedPromise> {
    return this.#write(this.#projectPath + "/promises", "POST", serializeRecord(record), decodeHostedPromise, options);
  }

  async replacePromise(record: PromiseRecord): Promise<HostedPromise> {
    // This older admin route does not replay requests. A second PUT creates
    // a second revision, so send a key but make only one attempt.
    return this.#json(this.#projectPath + "/promises/" + slug(record.id), decodeHostedPromise, {
      method: "PUT", contentType: "application/json", body: json(serializeRecord(record)),
      headers: { "Idempotency-Key": randomUUID() },
    });
  }

  async reportFinding(request: FindingRequest, options: WriteOptions = {}): Promise<Finding> {
    promiseIds(request.matches.map(({ promiseId }) => promiseId), true);
    const matches = request.matches.map(({ promiseId, reasons }) => {
      if (reasons.length > 20) invalidRequest("Provide up to 20 reasons per promise");
      return { promiseId, reasons: reasons.map(({ kind, path, anchor }) => ({
        kind, path: text(path, "reason.path", 512, true), anchor: text(anchor, "reason.anchor", 256, true),
      })) };
    });
    return this.#write(this.#projectPath + "/findings", "POST", {
      repo: text(request.repo, "repo", 256, true), prRef: text(request.prRef, "prRef", 280, true),
      ref: text(request.ref, "ref", 256, true), headSha: text(request.headSha, "headSha", 64, true),
      via: request.via, severity: request.severity, verdict: businessText(request.verdict, "verdict", 2048, true), matches,
    }, decodeFinding, options);
  }

  async listFindings(filters: FindingFilters = {}): Promise<HostedPage<Finding>> {
    const { cursor, limit, repo, prRef, ref, severity, promise } = filters;
    return this.#json(query(this.#projectPath + "/findings", {
      limit, cursor: text(cursor, "cursor", 48), repo: text(repo, "repo", 256, true),
      pr_ref: text(prRef, "prRef", 280, true), ref: text(ref, "ref", 256, true),
      severity, promise: text(promise, "promise", 128, true),
    }), page(decodeFinding));
  }

  async getFinding(id: string): Promise<Finding> {
    return this.#json(this.#projectPath + "/findings/" + uuid(id), decodeFinding);
  }

  async getImpact(ids: readonly string[]): Promise<Impact> {
    return this.#json(this.#projectPath + "/impact?promises=" + promiseIds(ids).join(","), decodeImpact);
  }

  async getOrgImpact(ids: readonly string[]): Promise<ImpactCounts> {
    return this.#json("/impact?promises=" + promiseIds(ids).join(","), decodeCounts);
  }

  async previewOrgImpact(request: ImpactRequest): Promise<ImpactCounts> {
    const ids = promiseIds(request.promiseIds);
    const proposed = request.proposed;
    for (const [id, values] of Object.entries(proposed ?? {})) {
      if (!ids.includes(id) || Object.keys(values).length > 64) invalidRequest("Invalid proposed impact values");
      for (const [key, value] of Object.entries(values)) {
        if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key)) invalidRequest("Invalid proposed impact field name");
        if (typeof value === "string") text(value, "proposed impact value", 512, true);
        else if (typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) {
          invalidRequest("Proposed impact values must contain JSON scalars");
        }
      }
    }
    return this.#json("/impact", decodeCounts, {
      method: "POST", contentType: "application/json", readOnly: true, body: json({ promiseIds: ids, proposed }),
    });
  }

  async exportPromises(): Promise<PromiseExport> {
    return this.#http.request(this.#url(this.#projectPath + "/export"), { accept: "text/markdown" }, (body, headers) => {
      const baseHash = baseHashHeader(headers);
      if (!baseHash) throw new Error("Missing promise export base hash");
      return { markdown: decodeMarkdown(body, headers), baseHash };
    });
  }

  async syncImport(markdown: string, baseHash?: string, options: SyncWriteOptions = {}): Promise<SyncImportResult> {
    if (baseHash !== undefined && !hashPattern.test(baseHash)) invalidRequest("baseHash must be a lowercase SHA-256 hash");
    const { repoSha, confirmedBy } = provenance(options);
    const path = this.#projectPath + "/sync/import";
    if (repoSha !== undefined || confirmedBy !== undefined) {
      return this.#write(path, "POST", { markdown, baseHash, repoSha, confirmedBy }, decodeSyncImport, options);
    }
    return this.#json(path, decodeSyncImport, {
      method: "POST", body: markdown, contentType: "text/markdown", write: options,
      headers: baseHash === undefined ? undefined : { "X-Divina-Base-Hash": baseHash },
    });
  }

  async putAnchors(id: string, anchors: Anchors | null, revision: number, options: SyncWriteOptions = {}): Promise<AnchorUpdate> {
    if (!Number.isSafeInteger(revision) || revision < 1 || revision > 2_147_483_647) invalidRequest("Invalid anchor revision");
    return this.#write(this.#projectPath + "/promises/" + slug(id) + "/anchors", "PUT", {
      anchors: serializeAnchors(anchors), ...provenance(options),
    }, decodeAnchorUpdate, options, { "If-Match": '"' + revision + '"' });
  }

  async importAccounts(csv: string, options: WriteOptions = {}): Promise<AccountImport> {
    if (Buffer.byteLength(csv) > 65_536) invalidRequest("Request body exceeds 64 KiB");
    let rows = 0;
    csvRows(csv, (row) => {
      if (++rows > 1_001 || row.length > 64) invalidRequest("Account CSV exceeds 1000 data rows or 64 columns");
      if (row.some((cell) => /[\u0000-\u001f\u007f]/u.test(cell) || Buffer.byteLength(cell) > 512)) {
        invalidRequest("Account CSV cells must be single-line and at most 512 UTF-8 bytes");
      }
    }, () => invalidRequest("Malformed account CSV"));
    return this.#json("/accounts/import", decodeAccountImport, {
      method: "POST", contentType: "text/csv", body: csv, write: options,
    });
  }

  async requestDecision(request: DecisionRequest, options: WriteOptions = {}): Promise<DecisionStatus> {
    const { kind, promiseId, findingId, summary, prUrl, proposedChange } = request;
    const { promise, value, scope, severity, enforce, owner } = proposedChange ?? {};
    const change = proposedChange && { promise, value, scope, severity, enforce, owner };
    return this.#write("/approvals", "POST", {
      project: this.#project, promiseId: slug(promiseId), kind, findingId: findingId === undefined ? undefined : uuid(findingId),
      summary: businessText(summary, "summary", 2000), prUrl: text(prUrl, "prUrl", 2048), proposedChange: change,
    }, decodeDecisionStatus, options);
  }

  /**
   * Active approved exceptions for exactly this pull request (`owner/name#number`) and these promise slugs
   * (1 to 100, distinct). Needs `promises:read`. Results follow request order; `active: false` means no valid
   * exception (none, expired, a revised promise, another PR). The server decides; this only validates the reply.
   */
  async getExceptions(request: { prRef: string; promiseIds: readonly string[] }): Promise<ExceptionLookup> {
    const { prRef, promiseIds } = request;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9]\d{0,11}$/.test(prRef)) invalidRequest("prRef must use owner/name#number");
    if (promiseIds.length < 1 || promiseIds.length > 100 || new Set(promiseIds).size !== promiseIds.length) {
      invalidRequest("promiseIds needs 1 to 100 distinct ids");
    }
    const result = await this.#json(query(this.#projectPath + "/exceptions", { prRef, promises: promiseIds.map(slug).join(",") }), decodeExceptions);
    // Strict: the reply must answer exactly what was asked, in order, or it cannot be trusted to green a check.
    if (result.items.length !== promiseIds.length || result.items.some((item, i) => item.promiseId !== promiseIds[i])) {
      throw new HostedError(200, "invalid_response", "Divina returned an incompatible response");
    }
    return result as ExceptionLookup;
  }

  /** Status fields only, even when read with a human credential. */
  async getDecisionStatus(id: string): Promise<DecisionStatus> {
    return this.#json("/approvals/" + uuid(id), decodeDecisionStatus);
  }

  async getDecisionDetail(id: string): Promise<DecisionDetail> {
    return this.#json("/approvals/" + uuid(id), decodeDecisionDetail);
  }

  async listDecisions(filters: DecisionFilters = {}): Promise<HostedPage<Approval>> {
    const { cursor, status, group, kind } = filters;
    return this.#json(query("/approvals", {
      status, kind, group: group === undefined ? undefined : uuid(group), cursor: cursor === undefined ? undefined : uuid(cursor),
    }), page(decodeApproval));
  }

  async decide(id: string, input: DecisionInput, options: WriteOptions = {}): Promise<DecisionStatus> {
    const payload = {
      decision: input.decision, note: text(input.note, "note", 2000),
      source: input.decision === "approve" ? text(input.source, "source", 2000) : undefined,
      expiresAt: input.decision === "exception" ? text(input.expiresAt, "expiresAt", 32) : undefined,
    };
    return this.#write("/approvals/" + uuid(id) + "/decision", "POST", payload, decodeDecisionStatus, options);
  }

  async withdrawDecision(id: string, options: WriteOptions = {}): Promise<DecisionStatus> {
    return this.#write("/approvals/" + uuid(id) + "/withdraw", "POST", {}, decodeDecisionStatus, options);
  }

  async listApprovalRouting(): Promise<{ items: ApprovalRouting[] }> {
    return this.#json(this.#projectPath + "/approval-routing", decodeRoutingList);
  }

  async putApprovalRouting(input: ApprovalRoutingInput, options: WriteOptions = {}): Promise<ApprovalRouting> {
    const { owner, groupId, requiredDecisions, webhookUrl } = input;
    return this.#write(this.#projectPath + "/approval-routing", "PUT", {
      owner: owner === null ? null : text(owner, "owner", 256), groupId, requiredDecisions,
      webhookUrl: webhookUrl == null ? webhookUrl : text(webhookUrl, "webhookUrl", 2048),
    }, decodeRouting, options);
  }

  async deleteApprovalRouting(owner: string | null, options: WriteOptions = {}): Promise<RemovedApprovalRoute> {
    return this.#write(this.#projectPath + "/approval-routing", "DELETE",
      { owner: owner === null ? null : text(owner, "owner", 256) }, decodeRemovedRoute, options);
  }

  async setApprovalWebhookSecret(secret: string, options: WriteOptions = {}): Promise<WebhookConfigured> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) invalidRequest("Webhook secret must be 32 bytes encoded as base64url");
    return this.#write(this.#projectPath + "/approval-routing/webhook-secret", "PUT", { secret }, decodeConfigured, options);
  }

  async exportAudit(): Promise<AuditEvent[]> {
    return this.#http.request(this.#url("/audit"), { accept: "application/x-ndjson" }, decodeAudit);
  }

  async exportAuditCsv(): Promise<string> {
    return this.#http.request(this.#url("/audit?format=csv"), { accept: "text/csv" }, decodeAuditCsv);
  }

  async verifyAudit(): Promise<AuditVerification> {
    return this.#json("/audit/verify", decodeAuditVerification);
  }

  #url(path: string): URL {
    return new URL(this.#org.href + path);
  }

  #decodeJson<T>(body: string, headers: Headers, decode: Decoder<T>): T {
    if (mediaType(headers) !== "application/json") throw new Error("Expected a JSON response");
    return decode(JSON.parse(body));
  }

  #json<T>(path: string, decode: Decoder<T>, request: Omit<HttpRequest, "accept"> = {}): Promise<T> {
    return this.#http.request(this.#url(path), { accept: "application/json", ...request },
      (body, headers) => this.#decodeJson(body, headers, decode));
  }

  #write<T>(path: string, method: "POST" | "PUT" | "DELETE", body: unknown, decode: Decoder<T>,
    write: WriteOptions, headers?: Record<string, string>): Promise<T> {
    return this.#json(path, decode, { method, write, body: json(body), headers, contentType: "application/json" });
  }
}
