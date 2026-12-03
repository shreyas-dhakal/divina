import type { Detect, ParseUnifiedDiff } from "@divina/core";
import type { StoreHandle } from "./store.js";
import { createReport, renderComment, type ReviewReport } from "./report.js";

interface ReviewOptions {
  failOnEnforced: boolean;
  commentWhenClean: boolean;
}

interface ReviewPorts {
  getDiff(): Promise<string>;
  upsertComment(body: string): Promise<void>;
  openStore(): StoreHandle;
  parseUnifiedDiff: ParseUnifiedDiff;
  detect: Detect;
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

  // A stale snapshot is always worth a comment, even when nothing was touched.
  if (report.touchedCount > 0 || options.commentWhenClean || report.source?.offlineSnapshot) {
    await ports.upsertComment(renderComment(report));
  }
  return report;
}
