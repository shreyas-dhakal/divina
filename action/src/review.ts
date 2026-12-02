import type { Detect, ParseUnifiedDiff, PromiseStore } from "@divina/core";
import { createReport, renderComment, type ReviewReport } from "./report.js";

interface ReviewOptions {
  promisesPath: string;
  failOnEnforced: boolean;
  commentWhenClean: boolean;
}

interface ReviewPorts {
  getDiff(): Promise<string>;
  upsertComment(body: string): Promise<void>;
  createLocalStore(path: string): PromiseStore;
  parseUnifiedDiff: ParseUnifiedDiff;
  detect: Detect;
}

export async function reviewPullRequest(options: ReviewOptions, ports: ReviewPorts): Promise<ReviewReport> {
  const patch = await ports.getDiff();
  const promises = await ports.createLocalStore(options.promisesPath).list();
  const matches = ports.detect(promises, ports.parseUnifiedDiff(patch));
  const report = createReport(promises, matches, options.failOnEnforced);

  if (report.touchedCount > 0 || options.commentWhenClean) {
    await ports.upsertComment(renderComment(report));
  }
  return report;
}
