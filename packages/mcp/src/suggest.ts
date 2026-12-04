import { Worker } from "node:worker_threads";
import type { AnchorSuggestion, PromiseRecord } from "@getdivina/core";

export interface SuggestionScan {
  suggestion: AnchorSuggestion;
  truncated: boolean;
}

/** Discovery and ranking in core are synchronous. Keep both off the MCP event loop. */
export function scanAnchors(root: string, promise: PromiseRecord): Promise<SuggestionScan> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./suggest-worker.js", import.meta.url), {
      workerData: { root, promise },
      resourceLimits: { maxOldGenerationSizeMb: 64 },
    });
    const truncated = (reason: string) => resolve({
      truncated: true,
      suggestion: {
        files: promise.anchors?.files ?? [],
        symbols: promise.anchors?.symbols ?? [],
        keys: promise.anchors?.keys ?? [],
        literals: promise.anchors?.literals ?? [],
        ignore: promise.anchors?.ignore ?? [],
        evidence: [],
        warnings: [`Repository scan truncated at the ${reason}. No new evidence is available.`],
      },
    });
    const timer = setTimeout(() => {
      truncated("3-second time limit");
      void worker.terminate();
    }, 3_000);

    worker.once("message", (result: SuggestionScan) => {
      clearTimeout(timer);
      resolve(result);
    });
    worker.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ERR_WORKER_OUT_OF_MEMORY") truncated("worker memory limit");
      else reject(error);
    });
    worker.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Anchor scan exited without a result (worker status ${code}).`));
    });
  });
}
