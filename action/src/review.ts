import type { Detect, ParseUnifiedDiff } from "@getdivina/core";
import type { StoreHandle } from "./store.js";
import { describeFailure, enrich, lookupExceptions, type HostedContext, type HostedOptions } from "./hosted.js";
import { applyExceptions, createReport, isEnforcedBlocking, renderComment, type ReviewReport } from "./report.js";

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
  const enforcedIds = report.touched.filter(({ promise }) => isEnforcedBlocking(promise)).map(({ promise }) => promise.id);
  if (context && enforcedIds.length > 0) {
    // Fail closed: any lookup failure leaves every enforced promise failing, exactly as without a server.
    try {
      applyExceptions(report, await lookupExceptions(context, enforcedIds), options.failOnEnforced);
    } catch (error) {
      report.exceptionLookupError = describeFailure(error);
      (ports.warn ?? (() => {}))(`Divina could not look up approved exceptions (${report.exceptionLookupError}); ` +
        "enforcement stays in effect. The token needs the promises:read scope.");
    }
  }
  if (context && options.hosted) {
    report.hosted = await enrich(report, options.hosted, context, ports.warn ?? (() => {}));
  }

  // A stale snapshot is always worth a comment, even when nothing was touched.
  if (report.touchedCount > 0 || options.commentWhenClean || report.source?.offlineSnapshot) {
    await ports.upsertComment(renderComment(report));
  }
  return report;
}
