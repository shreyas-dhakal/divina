import { changedIds, differsInServerFields, mergeExport } from "./export.js";
import { SYNC_BRANCH, type createGitHubRepo } from "./github.js";

export interface ExportPorts {
  exportPromises(): Promise<{ markdown: string; baseHash: string }>;
  github: ReturnType<typeof createGitHubRepo>;
}

export interface ExportResult {
  status: "unchanged" | "created" | "updated";
  pullUrl?: string;
}

const TITLE = "Sync PROMISES.md from Divina";

function idList(ids: string[]): string {
  // Ids are validated slugs (lowercase letters, digits, "-", "_", "."): safe in code spans.
  const shown = ids.slice(0, 20).map((id) => `\`${id.replace(/[^a-z0-9._-]/g, "")}\``).join(", ");
  return ids.length > 20 ? `${shown} and ${ids.length - 20} more` : shown;
}

function describeBody(ids: string[]): string {
  return [
    "This pull request was opened by the Divina Action (`mode: export-pr`). It updates the promises the Divina server owns.",
    "",
    `Promises changed on the server: ${ids.length === 0 ? "none listed" : idList(ids)}.`,
    "",
    "Anchors are owned by this repository and were kept as they are. The server wins on every other field. " +
      "Merging this pull request is how the repository copy updates. Re-running the Action updates this same pull request.",
  ].join("\n");
}

/** Opens or updates ONE pull request from `divina/promises-sync`. Never pushes to the default branch. */
export async function exportPullRequest(path: string, ports: ExportPorts): Promise<ExportResult> {
  const { github } = ports;
  const { markdown: serverMarkdown } = await ports.exportPromises();
  const base = await github.defaultBranch();
  const baseFile = await github.readFile(path, base.name);

  if (!differsInServerFields(serverMarkdown, baseFile?.text)) {
    return { status: "unchanged" };
  }
  const desired = mergeExport(serverMarkdown, baseFile?.text);
  const ids = changedIds(serverMarkdown, baseFile?.text);

  const branchFile = await github.readFile(path, SYNC_BRANCH);
  if (branchFile?.text !== desired) {
    await github.resetBranch(SYNC_BRANCH, base.sha, base.name);
    await github.commitFile(path, SYNC_BRANCH, desired, "Sync PROMISES.md from Divina", baseFile?.sha);
  }

  const open = await github.findOpenPull(SYNC_BRANCH);
  const body = describeBody(ids);
  if (open) {
    await github.updatePull(open.number, TITLE, body);
    return { status: "updated", pullUrl: open.html_url };
  }
  const created = await github.createPull(SYNC_BRANCH, base.name, TITLE, body);
  return { status: "created", pullUrl: created.html_url };
}
