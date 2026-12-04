import { createHash } from "node:crypto";
import { HostedClient, type FindingRequest, type FindingSeverity, type HostedClientOptions } from "@getdivina/remote-store";
import type { ExceptionView, ReviewReport } from "./report.js";

/**
 * The hosted extras of a review. Everything here talks only to the configured Divina server through the
 * typed HostedClient, and sends promise ids, anchors and paths. It never sends a diff or source text (D2).
 */

/** The slice of HostedClient the Action uses. Tests pass the real client against a local mock server. */
export type HostedApi = Pick<HostedClient, "reportFinding" | "getImpact" | "listFindings" | "getDecisionStatus" | "getExceptions">;

export interface HostedContext {
  api: HostedApi;
  /** `owner/name`. */
  repo: string;
  pullNumber: number;
  headSha?: string;
  /** Absolute server base (scheme, host and any path prefix, no trailing slash) for resolving server-relative links. */
  serverBase: string;
  /** From the event payload. Unknown counts as public: the safe side. */
  isPublicRepo: boolean;
  /** Print counts in a public repository even when the server returns them. Off by default. */
  publicImpactCounts: boolean;
}

/** What the Action learns from the event. Returns undefined (no hosted calls) when there is no token, e.g. a fork PR. */
export function createHostedContext(
  connection: HostedClientOptions,
  event: { repo: string; pullNumber: number; headSha?: string; isPublicRepo: boolean; publicImpactCounts: boolean },
): HostedContext | undefined {
  if (!connection.token) return undefined;
  const base = new URL(connection.url);
  return {
    api: new HostedClient(connection),
    ...event,
    serverBase: base.origin + base.pathname.replace(/\/+$/, ""),
  };
}

export interface HostedOptions {
  reportFindings: boolean;
  impact: boolean;
}

/** A count as shown in the comment: an exact number or a server-suppressed value such as `<5`, verbatim. */
export type CountText = number | string;

export type ImpactView =
  | { mode: "counts"; byId: Map<string, { accounts: CountText; conflicting: CountText }> }
  | { mode: "link"; url: string }
  | { mode: "hidden" };

export interface ApprovalView {
  state: "pending" | "approved" | "rejected" | "withdrawn" | "expired";
  decision: "approve" | "reject" | "exception" | null;
  exceptionActive: boolean;
  exceptionExpiresAt: string | null;
}

export interface HostedOutcome {
  impact?: ImpactView;
  /** Approvals linked to findings of this pull request that matched a blocking promise. Newest first. */
  approvals?: ApprovalView[];
  /** Set when reporting the finding failed. Never contains the token. */
  reportError?: string;
}

const SEVERITY_ORDER = { info: 1, review: 2, block: 3 } as const;
const TEXT_MAX = { path: 512, anchor: 256 };

/** Clip to a UTF-8 byte budget without splitting a code point. */
function clip(value: string, maxBytes: number): string {
  let out = value;
  while (Buffer.byteLength(out) > maxBytes) out = out.slice(0, -1);
  return out;
}

export function findingSeverity(report: ReviewReport): FindingSeverity {
  let worst: FindingSeverity = "ok";
  let rank = 0;
  for (const { promise } of report.touched) {
    if (SEVERITY_ORDER[promise.severity] > rank) {
      rank = SEVERITY_ORDER[promise.severity];
      worst = promise.severity;
    }
  }
  return worst;
}

/** Ids, reasons (kind, path, anchor) and a business verdict. No line text, no excerpt, no diff. */
export function buildFinding(report: ReviewReport, context: HostedContext): FindingRequest {
  const touched = report.touched.slice(0, 100);
  const verdict = report.touchedCount === 0
    ? "No promises were touched."
    : `${report.touchedCount} promise${report.touchedCount === 1 ? "" : "s"} touched, ` +
      `${report.blockingCount} enforced and blocking.`;
  return {
    repo: context.repo,
    prRef: `${context.repo}#${context.pullNumber}`,
    ...(context.headSha && /^[0-9a-f]{40}$/i.test(context.headSha) ? { headSha: context.headSha } : {}),
    via: "action",
    severity: findingSeverity(report),
    verdict,
    matches: touched.map(({ promise, reasons }) => ({
      promiseId: promise.id,
      reasons: reasons.slice(0, 20).map(({ kind, path, anchor }) => ({
        kind, path: clip(path, TEXT_MAX.path), anchor: clip(anchor, TEXT_MAX.anchor),
      })),
    })),
  };
}

/** Re-running the same check on the same head reports the same finding instead of a duplicate. */
export function idempotencyKey(request: FindingRequest): string {
  return "action-" + createHash("sha256").update(JSON.stringify(request)).digest("hex").slice(0, 48);
}

function absoluteLink(base: string, relative: string): string {
  return base + relative;
}

function toImpactView(
  impact: Awaited<ReturnType<HostedApi["getImpact"]>>, context: HostedContext,
): ImpactView {
  if (impact.mode === "link-only") {
    return { mode: "link", url: absoluteLink(context.serverBase, impact.url) };
  }
  // Public repositories never get numbers unless the workflow explicitly opts in. Tiny counts re-identify.
  if (context.isPublicRepo && !context.publicImpactCounts) return { mode: "hidden" };
  return {
    mode: "counts",
    byId: new Map(impact.promises.map((entry) => [entry.id, {
      accounts: entry.accounts.inScope, conflicting: entry.conflicting.count,
    }])),
  };
}

type Warn = (message: string) => void;

/** Failure text safe for logs: the typed client already redacts its token, and only the status class is kept. */
function describe(error: unknown): string {
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number" && status > 0) return `the server answered HTTP ${status}`;
  return "the request failed";
}

export async function enrich(
  report: ReviewReport, options: HostedOptions, context: HostedContext, warn: Warn,
): Promise<HostedOutcome> {
  const outcome: HostedOutcome = {};
  const ids = [...new Set(report.touched.map(({ promise }) => promise.id))].slice(0, 100);

  if (options.reportFindings) {
    try {
      const request = buildFinding(report, context);
      await context.api.reportFinding(request, { idempotencyKey: idempotencyKey(request) });
    } catch (error) {
      outcome.reportError = describe(error);
      warn(`Divina could not report this check to the server (${outcome.reportError}). ` +
        "The token needs the findings:write scope.");
    }
  }

  if (options.impact && ids.length > 0) {
    try {
      outcome.impact = toImpactView(await context.api.getImpact(ids), context);
    } catch (error) {
      warn(`Divina could not read account impact (${describe(error)}). The token needs the impact:read scope.`);
    }
  }

  const blocking = report.touched.filter(({ promise }) => promise.severity === "block" && promise.enforce === true);
  if (blocking.length > 0) {
    try {
      outcome.approvals = await lookupApprovals(
        context, new Set(blocking.map(({ promise }) => promise.id)),
      );
    } catch (error) {
      warn(`Divina could not look up approvals for this pull request (${describe(error)}). ` +
        "The token needs findings:read and approvals:request.");
    }
  }
  return outcome;
}

/**
 * The server has no "approvals for a pull request" route, and a machine-readable approval status does not name
 * its promise. Findings carry the PR and their linked approvals (`approvalState`), so: list this PR's findings,
 * collect the approvals linked to a finding that matched a promise blocking here, and read each status. An
 * approval appears only if it was requested with a finding of this PR. The result is PR-level, not per promise.
 */
async function lookupApprovals(context: HostedContext, wanted: Set<string>): Promise<ApprovalView[]> {
  const ids: string[] = [];
  const page = await context.api.listFindings({
    repo: context.repo, prRef: `${context.repo}#${context.pullNumber}`, limit: 100,
  });
  for (const finding of page.items) {
    if (!finding.matches.some(({ promiseId }) => wanted.has(promiseId))) continue;
    for (const { id } of finding.approvalState) if (!ids.includes(id)) ids.push(id);
  }
  const views: ApprovalView[] = [];
  for (const id of ids.slice(0, 20)) {
    const status = await context.api.getDecisionStatus(id);
    views.push({
      state: status.state, decision: status.decision,
      exceptionActive: status.exceptionActive, exceptionExpiresAt: status.exceptionExpiresAt,
    });
  }
  return views;
}

/** The failure message when `report-required` is set and reporting failed, else undefined. */
export function requiredReportFailure(report: ReviewReport, required: boolean): string | undefined {
  return required && report.hosted?.reportError
    ? "Divina could not report this check to the server and report-required is true."
    : undefined;
}

/**
 * Ask the server which of these enforced promise ids have an ACTIVE exception for exactly this pull request
 * (`owner/name#number` from GitHub's own environment, never from an input or a comment). Only entries the server
 * marks active, for an id that was asked, with a future expiry, count. Throws when the lookup fails: the caller
 * must then keep enforcing. More than 100 ids are not asked about, so the surplus stays enforced.
 */
export async function lookupExceptions(
  context: HostedContext, promiseIds: readonly string[], now: () => number = Date.now,
): Promise<Map<string, ExceptionView>> {
  const ids = [...new Set(promiseIds)].slice(0, 100);
  const found = new Map<string, ExceptionView>();
  if (ids.length === 0) return found;
  const reply = await context.api.getExceptions({ prRef: `${context.repo}#${context.pullNumber}`, promiseIds: ids });
  for (const item of reply.items) {
    if (!item.active || !ids.includes(item.promiseId) || !(Date.parse(item.expiresAt) > now())) continue;
    found.set(item.promiseId, { deciderRole: item.deciderRole, expiresAt: item.expiresAt, approvalId: item.approvalId });
  }
  return found;
}

export { describe as describeFailure };
