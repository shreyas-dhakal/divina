import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { HostedClient, HostedError, type DivinaConfig } from "@getdivina/remote-store";
import type { IO } from "./commands.js";
import { parseMarkdown } from "./anchor-editor.js";
import { businessFields, fingerprintRecord, mergeSyncMarkdown, syncSnapshot, type PromiseFingerprint } from "./sync-merge.js";

type RemoteConfig = Extract<DivinaConfig, { store: "remote" }>;
const stateName = ".divina/sync.json";
const hash = /^[a-f0-9]{64}$/;

interface SyncState {
  version: 1;
  target: string[];
  baseHash: string;
  promises: Record<string, PromiseFingerprint>;
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function parseState(raw: string): SyncState {
  const invalid = () => new Error(`Invalid ${stateName}. Run divina sync pull to record a new base.`);
  let state: SyncState;
  try {
    state = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (state?.version !== 1 || !Array.isArray(state.target) || !state.target.every((value) => typeof value === "string")
    || typeof state.baseHash !== "string" || !hash.test(state.baseHash)
    || !state.promises || typeof state.promises !== "object" || Array.isArray(state.promises)) {
    throw invalid();
  }
  for (const record of Object.values(state.promises)) {
    if (!record || typeof record.anchors !== "string" || !hash.test(record.anchors)
      || !Array.isArray(record.business) || record.business.length !== businessFields.length
      || !record.business.every((value) => typeof value === "string" && hash.test(value))
      || (record.revision !== undefined && (typeof record.revision !== "string" || !/^\d+$/.test(record.revision)))) {
      throw invalid();
    }
  }
  return state;
}

async function writeAtomic(path: string, data: string, mode?: number): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const temp = await mkdtemp(join(dir, ".divina-write-"));
  try {
    const staged = join(temp, "new");
    await writeFile(staged, data, { mode });
    await rename(staged, path);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function showDiff(before: string | undefined, after: string, io: IO): Promise<void> {
  if (before === after) {
    io.out("No changes to PROMISES.md.\n");
    return;
  }
  const cwd = await mkdtemp(join(tmpdir(), "divina-sync-diff-"));
  try {
    await writeFile(join(cwd, "after"), after);
    if (before !== undefined) await writeFile(join(cwd, "before"), before);
    const diff = spawnSync("git", [
      "diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color",
      "--src-prefix=a/", "--dst-prefix=b/", "--", before === undefined ? "/dev/null" : "before", "after",
    ], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (diff.error || (diff.status !== 0 && diff.status !== 1)) throw new Error("Could not preview the sync diff.");
    // The temporary names only occur in the diff headers before the first hunk.
    const hunk = diff.stdout.indexOf("\n@@");
    const headers = hunk === -1 ? diff.stdout : diff.stdout.slice(0, hunk);
    io.out(headers.replaceAll("a/before", "a/PROMISES.md").replaceAll("a/after", "a/PROMISES.md")
      .replaceAll("b/after", "b/PROMISES.md") + (hunk === -1 ? "" : diff.stdout.slice(hunk)));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function printStatus(
  io: IO, baseHash: string, remote: Map<string, PromiseFingerprint>, localMarkdown: string | undefined, state?: SyncState,
): void {
  const base = new Map(Object.entries(state?.promises ?? {}));
  io.out(`Server base: ${baseHash}\nLocal base:  ${state?.baseHash ?? "(none)"}\n`);
  if (!state) {
    io.out("Server changes: no saved base. Comparing local promises with the current export.\n");
  } else {
    const changes = [...new Set([...base.keys(), ...remote.keys()])].sort().flatMap((id) => {
      const old = base.get(id);
      const current = remote.get(id);
      if (!old) return [`  ${id}: added`];
      if (!current) return [`  ${id}: removed`];
      return old.revision !== current.revision || !isDeepStrictEqual(old.business, current.business)
        ? [`  ${id}: changed`] : [];
    });
    io.out(changes.length ? `Server changes:\n${changes.join("\n")}\n` : "Server changes: none\n");
  }

  if (localMarkdown === undefined) {
    io.out("Local file is missing.\n");
    return;
  }
  const compare = state ? base : remote;
  const local = new Map(parseMarkdown(localMarkdown).map((record) => [record.id, fingerprintRecord(record)]));
  const edits = [...new Set([...local.keys(), ...compare.keys()])].sort().flatMap((id) => {
    const previous = compare.get(id);
    const repo = local.get(id);
    if (!repo) return [`  ${id}: missing locally`];
    if (!previous) return [`  ${id}: added locally`];
    const current = remote.get(id);
    const changed = businessFields.filter((_field, index) => previous.business[index] !== repo.business[index]);
    const conflicts = current && businessFields.filter(
      (_field, index) => previous.business[index] !== repo.business[index] && current.business[index] !== repo.business[index],
    );
    const anchors = previous.anchors !== repo.anchors;
    if (changed.length) {
      const detail = conflicts?.length ? `; conflicts on push: ${conflicts.join(", ")}` : "";
      return [`  ${id}: business fields (${changed.join(", ")})${anchors ? " and anchors" : ""}${detail}`];
    }
    return anchors ? [`  ${id}: anchors-only`] : [];
  });
  io.out(edits.length ? `Local edits:\n${edits.join("\n")}\n` : "Local edits: none\n");
}

export async function runSync(
  command: "status" | "pull" | "push",
  config: RemoteConfig,
  io: IO,
  options: { force?: boolean; diff?: boolean },
): Promise<number> {
  const client = new HostedClient(config.remote);
  const cwd = io.cwd ?? process.cwd();
  // Git provides the path back to the worktree root, relative to the CLI's cwd.
  const root = resolve(cwd, io.git(["rev-parse", "--show-cdup"]).trimEnd());
  const localPath = config.local.path;
  const repoPath = relative(root, localPath);
  if (!repoPath || repoPath === ".." || repoPath.startsWith("../") || repoPath.startsWith("..\\") || isAbsolute(repoPath)) {
    throw new Error("The local promises file must be within the Git worktree for sync.");
  }
  const statePath = join(root, stateName);
  const target = [new URL(config.remote.url).href.replace(/\/+$/, ""), config.remote.org, config.remote.project, repoPath];
  const getState = (raw: string | undefined) => {
    if (raw === undefined) return;
    const state = parseState(raw);
    if (isDeepStrictEqual(state.target, target)) return state;
    io.err(`divina: ${stateName} belongs to a different project or file. Run divina sync pull to record this project's base.\n`);
  };
  const save = (state: SyncState) => writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");

  if (command === "pull") {
    const assertClean = () => {
      if (!options.diff && !options.force && io.git([
        "-C", root, "--literal-pathspecs", "status", "--porcelain=v1", "--untracked-files=all", "--ignored",
        "--no-renames", "--", repoPath,
      ])) {
        throw new Error("PROMISES.md has uncommitted changes. Commit them, preview with --diff, or use --force.");
      }
    };
    assertClean();
    const { markdown, baseHash } = await client.exportPromises();
    const local = await readOptional(localPath);
    const merged = mergeSyncMarkdown(markdown, local ?? "");
    if (options.diff) {
      await showDiff(local, merged, io);
      return 0;
    }
    assertClean();
    if (local !== merged) {
      const existing = local === undefined ? undefined : await lstat(localPath);
      if (existing?.isSymbolicLink()) throw new Error("Cannot replace a symlink with a synced promises file.");
      await writeAtomic(localPath, merged, existing === undefined ? undefined : existing.mode & 0o777);
    }
    const promises = Object.fromEntries(syncSnapshot(markdown));
    await save({ version: 1, target, baseHash, promises });
    io.out(`${local === merged ? "PROMISES.md already matches the merged export." : "Pulled PROMISES.md."}\nBase: ${baseHash}\n`);
    return 0;
  }

  const raw = await readOptional(statePath);
  const state = getState(raw);
  if (command === "status") {
    const { markdown, baseHash } = await client.exportPromises();
    printStatus(io, baseHash, syncSnapshot(markdown), await readOptional(localPath), state);
    return 0;
  }

  const local = await readFile(localPath, "utf8");
  const records = new Map(parseMarkdown(local).map((record) => [record.id, record]));
  const result = await client.syncImport(local, state?.baseHash).catch((error: unknown) => {
    if (error instanceof HostedError && error.code === "unknown_base_hash") {
      throw new Error("unknown_base_hash: Server has no record of this base. Review sync pull --diff before pulling and retrying.");
    }
    throw error;
  });
  if (result.stale) {
    io.out(`Server base advanced to ${result.baseHash}.\nChanged on server: ${result.changedOnServer.join(", ") || "none"}\n`);
  }
  for (const item of result.items) {
    const detail = item.status === "conflict"
      ? ` (${Object.keys(item.fields).filter((field) => item.fields[field as keyof typeof item.fields] !== undefined).join(", ")}) — repo-edit approval ${item.approvalId} (pending)` +
        (item.anchorsUpdated ? "; anchors applied" : "")
      : "";
    io.out(`${item.id}: ${item.status}${detail}\n`);
  }
  if (!result.items.length) io.out("No promises to push.\n");
  if (result.items.some(({ status }) => status === "conflict")) {
    io.out([
      "",
      "A conflict is a repository edit to business fields. The server kept its own value; nothing was overwritten.",
      "The approval ID above is a real repo-edit approval: the promise's routed reviewers (admin or approver) approve or reject it,",
      "and approval applies the proposed fields to the server. Rejection or expiry (7 days) leaves the server value.",
      "Follow it with decision_status (MCP) or HostedClient.getDecisionStatus(id). The web app has no approvals inbox yet.",
      "To resubmit after expiry or a stale base: `divina sync pull --diff`, reapply the edit, push again.",
      "",
    ].join("\n"));
  }
  // Keep the business base associated with the file. A stale push did not import new business fields.
  if (state && await readOptional(statePath) === raw) {
    for (const item of result.items) {
      const record = records.get(item.id);
      if (item.status !== "unknown" && record && Object.hasOwn(state.promises, item.id)) {
        state.promises[item.id]!.anchors = fingerprintRecord(record).anchors;
      }
    }
    if (JSON.stringify(state, null, 2) + "\n" !== raw) await save(state);
  }
  return result.items.some(({ status }) => status === "conflict") ? 1 : 0;
}
