import type { Match, MatchReason, PromiseRecord } from "@divina/core";
import type { ApprovalView, CountText, HostedOutcome } from "./hosted.js";

export const COMMENT_MARKER = "<!-- divina:promise-review -->";

interface TouchedPromise {
  promise: PromiseRecord;
  reasons: MatchReason[];
}

export interface ReviewReport {
  touched: TouchedPromise[];
  touchedCount: number;
  blockingCount: number;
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
  const blockingCount = touched.filter(({ promise }) =>
    promise.severity === "block" && promise.enforce === true,
  ).length;

  return {
    touched,
    touchedCount: touched.length,
    blockingCount,
    shouldFail: failOnEnforced && blockingCount > 0,
  };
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
    return [
      `### ${escapeMarkdown(promise.id)}`,
      escapeMarkdown(promise.promise),
      `- **Source** · ${escapeMarkdown(promise.source)}`,
      `- **Severity** · ${promise.severity}`,
      `- **Owner** · ${escapeMarkdown(promise.owner || "Unassigned")}`,
      ...(impactLine ? [`- **Account impact** · ${impactLine}`] : []),
      "- **Match reasons**",
      ...matchDetails,
    ].join("\n");
  });
  return [
    heading,
    `Touched promises · ${report.touchedCount}\nEnforced blocking promises · ${report.blockingCount}`,
    ...impactSummary(report),
    ...(report.blockingCount > 0 ? approvalSummary(report.hosted?.approvals) : []),
    ...entries,
  ].join("\n\n");
}
