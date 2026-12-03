import type { Detect, ParseUnifiedDiff } from "@divina/core";
import type { StoreHandle } from "./store.js";
import { enrich, type HostedContext, type HostedOptions } from "./hosted.js";
import { createReport, renderComment, type ReviewReport } from "./report.js";

interface ReviewOptions {
  failOnEnforced: boolean;
  commentWhenClean: boolean;
  hosted?: HostedOptions;
}

interface ReviewPorts {
  getDiff(): Promise<string>;
  upsertComment(body: string): Promise<void>;
  openStore(): StoreHandle;
  parseUnifiedDiff: ParseUnifiedDiff;
  detect: Detect;
  /** Context for the hosted extras. Absent for a local store, a fork PR without a token, or no remote. */
  hostedContext?(remoteConnection: NonNullable<StoreHandle["remote"]>["connection"]): HostedContext | undefined;
  warn?(message: string): void;
}

export async function reviewPullRequest(options: ReviewOptions, ports: ReviewPorts): Promise<ReviewReport> {
  const patch = await ports.getDiff();
  const handle = ports.openStore();
  const promises = await handle.store.list();
  const matches = ports.detect(promises, ports.parseUnifiedDiff(patch));
  const report = createReport(promises, matches, options.failOnEnforced);
  if (handle.remote) {
    report.source = { project: handle.remote.project, offlineSnapshot: handle.remote.fellBack() !== undefined };
  }

  const context = handle.remote && options.hosted ? ports.hostedContext?.(handle.remote.connection) : undefined;
  if (context && options.hosted) {
    report.hosted = await enrich(report, options.hosted, context, ports.warn ?? (() => {}));
  }

  // A stale snapshot is always worth a comment, even when nothing was touched.
  if (report.touchedCount > 0 || options.commentWhenClean || report.source?.offlineSnapshot) {
    await ports.upsertComment(renderComment(report));
  }
  return report;
}
