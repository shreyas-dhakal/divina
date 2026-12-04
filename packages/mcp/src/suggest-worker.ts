import { parentPort, workerData } from "node:worker_threads";
import { createFsRepoReader, DEFAULT_PROMISES_PATH, suggestAnchors, type PromiseRecord } from "@getdivina/core";
import type { SuggestionScan } from "./suggest.js";

const { root, promise } = workerData as { root: string; promise: PromiseRecord };
const maxFiles = 1_000;
const maxBytes = 4 * 1024 * 1024;
const reader = createFsRepoReader(root);
const paths = reader.listFiles().filter((path) => path !== DEFAULT_PROMISES_PATH);
const files = new Map<string, string>();
const limits: string[] = [];
let bytes = 0;

if (paths.length > maxFiles) limits.push("1,000-file evidence limit");
for (const path of paths.slice(0, maxFiles)) {
  const content = reader.readFile(path);
  if (content === undefined) continue;
  bytes += Buffer.byteLength(content);
  if (bytes > maxBytes) {
    limits.push("4 MiB evidence byte limit");
    break;
  }
  files.set(path, content);
}

const suggestion = suggestAnchors(promise, {
  listFiles: () => [...files.keys()],
  readFile: (path) => files.get(path),
});
if (limits.length) suggestion.warnings.push(`Repository scan truncated at the ${limits.join(" and ")}.`);
parentPort!.postMessage({ suggestion, truncated: limits.length > 0 } satisfies SuggestionScan);
