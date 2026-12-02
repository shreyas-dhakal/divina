import type { Match, MatchReason, PromiseRecord } from "@divina/core";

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

export function renderComment(report: ReviewReport): string {
  const heading = `${COMMENT_MARKER}\n## Divina promise review`;
  if (report.touchedCount === 0) {
    return `${heading}\n\nNo promises were touched.`;
  }

  const entries = report.touched.map(({ promise, reasons }) => {
    const matchDetails = reasons.map(({ kind, anchor, path, line }) => {
      const location = line === undefined ? "" : ` · ${escapeMarkdown(line)}`;
      return `  - ${kind} · ${escapeMarkdown(anchor)} · ${escapeMarkdown(path)}${location}`;
    });
    return [
      `### ${escapeMarkdown(promise.id)}`,
      escapeMarkdown(promise.promise),
      `- **Source** · ${escapeMarkdown(promise.source)}`,
      `- **Severity** · ${promise.severity}`,
      `- **Owner** · ${escapeMarkdown(promise.owner || "Unassigned")}`,
      "- **Match reasons**",
      ...matchDetails,
    ].join("\n");
  });
  return [
    heading,
    `Touched promises · ${report.touchedCount}\nEnforced blocking promises · ${report.blockingCount}`,
    ...entries,
  ].join("\n\n");
}
