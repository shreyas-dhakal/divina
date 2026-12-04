import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createFsRepoReader, DEFAULT_PROMISES_PATH, suggestAnchors, type AnchorSuggestion } from "@getdivina/core";
import { anchorLists, mergeAnchors, parseMarkdown } from "./anchor-editor.js";
import type { IO } from "./commands.js";

const editFile = ".PROMISES.md.divina-anchors.tmp";

async function readMarkdown(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("PROMISES.md must be a regular file.");
    return { bytes: await file.readFile(), mode: stat.mode };
  } finally {
    await file.close();
  }
}

async function saveMarkdown(path: string, staged: string, before: Buffer, markdown: string) {
  // An exclusive sibling file serializes CLI writers and permits an atomic rename.
  const temporary = await open(staged, "wx", 0o600);
  let renamed = false;
  try {
    try {
      await temporary.writeFile(markdown, "utf8");
      const current = await readMarkdown(path);
      if (!current.bytes.equals(before)) {
        throw new Error("PROMISES.md changed during review. Run anchors apply again.");
      }
      await temporary.chmod(current.mode & 0o777);
    } finally {
      await temporary.close();
    }
    await rename(staged, path);
    renamed = true;
  } finally {
    if (!renamed) await unlink(staged);
  }
}

function renderSuggestion(id: string, suggestion: AnchorSuggestion): string {
  const lines = [`Suggested anchors for ${id}`];
  for (const key of anchorLists) {
    if (suggestion[key].length === 0) continue;
    lines.push(`${key}:`);
    for (const anchor of suggestion[key]) {
      const evidence = suggestion.evidence.find((item) => item.anchor === anchor);
      const reason = evidence ? `  (${evidence.path}:${evidence.line} · ${evidence.why})` : "";
      lines.push(`  - ${anchor}${reason}`);
    }
  }
  if (lines.length === 1) lines.push("  No anchors suggested.");
  lines.push(...suggestion.warnings.map((warning) => `Warning: ${warning}`));
  return lines.join("\n") + "\n";
}

export async function runAnchors(args: string[], io: IO): Promise<number> {
  const [command, ...rest] = args;
  if (command !== "suggest" && command !== "apply") {
    throw new Error("Usage: divina anchors suggest <id> [--root dir] [--format text|json] or divina anchors apply <id> [--root dir] [--yes]");
  }
  const common = { args: rest, allowPositionals: true } as const;
  const rootOption = { type: "string" } as const;
  const { values, positionals }: {
    values: { root?: string; format?: string; yes?: boolean };
    positionals: string[];
  } = command === "suggest"
    ? parseArgs({ ...common, options: { root: rootOption, format: { type: "string" } } })
    : parseArgs({ ...common, options: { root: rootOption, yes: { type: "boolean" } } });
  if (positionals.length !== 1 || !positionals[0]) throw new Error(`anchors ${command} requires one promise ID.`);
  if (values.format !== undefined && values.format !== "text" && values.format !== "json") {
    throw new Error('--format must be "text" or "json"');
  }

  const id = positionals[0];
  const root = resolve(io.cwd ?? process.cwd(), values.root ?? ".");
  const path = join(root, DEFAULT_PROMISES_PATH);
  const { bytes } = await readMarkdown(path);
  const markdown = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const promises = parseMarkdown(markdown);
  const promise = promises.find((record) => record.id === id);
  if (!promise) throw new Error(`Unknown promise ID ${JSON.stringify(id)} in PROMISES.md.`);

  const reader = createFsRepoReader(root);
  const suggestion = suggestAnchors(promise, {
    listFiles: () => reader.listFiles().filter((file) => file !== DEFAULT_PROMISES_PATH && file !== editFile),
    readFile: reader.readFile,
  });
  if (command === "suggest") {
    io.out(values.format === "json" ? JSON.stringify({ id, ...suggestion }, null, 2) + "\n" : renderSuggestion(id, suggestion));
    return 0;
  }

  const edit = mergeAnchors(markdown, promises, promise, suggestion);
  if (!edit.diff) {
    io.out(`No new anchors for ${id}.\n`);
    return 0;
  }
  io.out(edit.diff);
  for (const warning of suggestion.warnings) io.err(`Warning: ${warning}\n`);
  if (!values.yes) {
    if (!io.confirm) throw new Error("Pass --yes to apply anchors in a non-interactive session.");
    if (!await io.confirm(`Apply these anchors for ${id}? [y/N] `)) {
      io.out("Anchor edit cancelled.\n");
      return 0;
    }
  }
  await saveMarkdown(path, join(root, editFile), bytes, edit.markdown);
  io.out(`Applied anchors for ${id}. Review them before setting confirmed: true.\n`);
  return 0;
}
