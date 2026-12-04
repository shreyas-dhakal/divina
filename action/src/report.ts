import type { Match, MatchReason, PromiseRecord } from "@getdivina/core";
import type { ApprovalView, CountText, HostedOutcome } from "./hosted.js";

export const COMMENT_MARKER = "<!-- divina:promise-review -->";

interface TouchedPromise {
  promise: PromiseRecord;
  reasons: MatchReason[];
}

/** An approved, unexpired exception the server confirmed for exactly this PR and this promise revision. */
export interface ExceptionView {
  deciderRole: "admin" | "approver";
  expiresAt: string;
  approvalId: string;
}

export interface ReviewReport {
  touched: TouchedPromise[];
  touchedCount: number;
  /** Touched promises with `severity: block` and `enforce: true`, with or without an exception. */
  blockingCount: number;
  /** Enforced blocking promises waived by an active exception, by promise id. Empty without a server confirmation. */
  exceptions: Map<string, ExceptionView>;
  /** Set when the exception lookup was needed and failed. Enforcement stays in effect. Never contains the token. */
  exceptionLookupError?: string;
  shouldFail: boolean;
  /** Present only for a hosted store. */
  source?: { project: string; offlineSnapshot: boolean };
  /** Present only when hosted extras ran. Validated server data, rendered as counts and states only. */
  hosted?: HostedOutcome;
}

export function createReport(
  promises: PromiseRecord[],
  matches: Match[],
  failOnEnforced: boolean,
): ReviewReport {
  const reasonsById = new Map<string, MatchReason[]>();
  for (const match of matches) {
    const reasons = reasonsById.get(match.promiseId) ?? [];
    for (const reason of match.reasons) {
      reasons.push(reason);
    }
    reasonsById.set(match.promiseId, reasons);
  }
  const touched = promises.flatMap((promise) => {
    const reasons = reasonsById.get(promise.id);
    return reasons ? [{ promise, reasons }] : [];
  });
  const blockingCount = touched.filter(({ promise }) => isEnforcedBlocking(promise)).length;

  return {
    touched,
    touchedCount: touched.length,
    blockingCount,
    exceptions: new Map(),
    shouldFail: failOnEnforced && blockingCount > 0,
  };
}

export function isEnforcedBlocking(promise: PromiseRecord): boolean {
  return promise.severity === "block" && promise.enforce === true;
}

/** Enforced blocking promises that still fail the check: those without a confirmed active exception. */
export function unwaivedCount(report: ReviewReport): number {
  return report.touched.filter(({ promise }) => isEnforcedBlocking(promise) && !report.exceptions.has(promise.id)).length;
}

/** Record confirmed exceptions and recompute the verdict. A promise with no exception here keeps failing. */
export function applyExceptions(report: ReviewReport, found: Map<string, ExceptionView>, failOnEnforced: boolean): void {
  report.exceptions = found;
  report.shouldFail = failOnEnforced && unwaivedCount(report) > 0;
}

function escapeMarkdown(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_{}[\]()#+!|~]/g, "\\$&")
    .replace(/@/g, "&#64;")
    .replace(/^-(?= )/, "\\-")
    .replace(/^(\d+)\.(?= )/, "$1\\.");
}

const SUPPRESSED = /^<\d{1,6}$/;

/** An exact count or a server-suppressed value like `<5`, printed verbatim. Anything else is not shown. */
function countText(value: CountText): string | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined;
  return SUPPRESSED.test(value) ? escapeMarkdown(value) : undefined;
}

export function renderImpactLine(accounts: CountText, conflicting: CountText): string | undefined {
  const affected = countText(accounts);
  const conflict = countText(conflicting);
  if (affected === undefined || conflict === undefined) return undefined;
  const noun = affected === "1" ? "account" : "accounts";
  return `Affects ${affected} ${noun}; ${conflict} with a conflicting contract term`;
}

function impactSummary(report: ReviewReport): string[] {
  const impact = report.hosted?.impact;
  if (!impact || report.touchedCount === 0) return [];
  if (impact.mode === "link") {
    return [`Account impact · [View in Divina](${impact.url})`];
  }
  if (impact.mode === "hidden") {
    return ["Account impact · counts are not shown in public repositories."];
  }
  return [];
}

function approvalSummary(approvals: ApprovalView[] | undefined): string[] {
  if (!approvals || approvals.length === 0) return [];
  const lines = approvals.map((approval) => {
    const exception = approval.exceptionActive && approval.exceptionExpiresAt
      ? ` · exception active until ${escapeMarkdown(approval.exceptionExpiresAt.slice(0, 10))}` : "";
    return `- ${approval.state}${approval.decision ? ` (${approval.decision})` : ""}${exception}`;
  });
  return ["**Approval requests for this pull request**", ...lines];
}

/** Which human role approved, until when (UTC), and which approval. All three come from the validated server reply. */
export function exceptionText(waiver: ExceptionView): string {
  const expires = waiver.expiresAt.slice(0, 16).replace("T", " ") + " UTC";
  return `Exception approved by ${waiver.deciderRole}, expires ${expires}, approval ${escapeMarkdown(waiver.approvalId)}`;
}

function enforcementNotes(report: ReviewReport): string[] {
  const notes: string[] = [];
  if (report.exceptionLookupError) {
    notes.push(
      `> **Enforcement stays in effect:** Divina could not check for approved exceptions (${escapeMarkdown(report.exceptionLookupError)}). ` +
        "Enforced promises without a confirmed exception still fail this check.",
    );
  }
  if (report.exceptions.size > 0) {
    notes.push(`Enforced promises waived by an approved exception · ${report.exceptions.size}`);
  }
  return notes;
}

function sourceNotes(report: ReviewReport): string[] {
  if (!report.source) return [];
  const notes = [`Promise source · hosted project ${escapeMarkdown(report.source.project)}`];
  if (report.source.offlineSnapshot) {
    notes.push(
      "> **Warning: the Divina server was unreachable.** This review used an offline snapshot " +
        "(the last cached copy or the exported promises file), which may be out of date. " +
        "Promises changed on the server since then were not checked.",
    );
  }
  return notes;
}

export function renderComment(report: ReviewReport): string {
  const heading = [`${COMMENT_MARKER}\n## Divina promise review`, ...sourceNotes(report)].join("\n\n");
  if (report.touchedCount === 0) {
    return `${heading}\n\nNo promises were touched.`;
  }

  const entries = report.touched.map(({ promise, reasons }) => {
    const matchDetails = reasons.map(({ kind, anchor, path, line }) => {
      const location = line === undefined ? "" : ` · ${escapeMarkdown(line)}`;
      return `  - ${kind} · ${escapeMarkdown(anchor)} · ${escapeMarkdown(path)}${location}`;
    });
    const impact = report.hosted?.impact;
    const counts = impact?.mode === "counts" ? impact.byId.get(promise.id) : undefined;
    const impactLine = counts && renderImpactLine(counts.accounts, counts.conflicting);
    const waiver = report.exceptions.get(promise.id);
    return [
      `### ${escapeMarkdown(promise.id)}`,
      escapeMarkdown(promise.promise),
      `- **Source** · ${escapeMarkdown(promise.source)}`,
      `- **Severity** · ${promise.severity}`,
      ...(waiver ? [`- **Exception** · ${exceptionText(waiver)}`] : []),
      `- **Owner** · ${escapeMarkdown(promise.owner || "Unassigned")}`,
      ...(impactLine ? [`- **Account impact** · ${impactLine}`] : []),
      "- **Match reasons**",
      ...matchDetails,
    ].join("\n");
  });
  return [
    heading,
    `Touched promises · ${report.touchedCount}\nEnforced blocking promises · ${report.blockingCount}`,
    ...enforcementNotes(report),
    ...impactSummary(report),
    ...(report.blockingCount > 0 ? approvalSummary(report.hosted?.approvals) : []),
    ...entries,
  ].join("\n\n");
}
