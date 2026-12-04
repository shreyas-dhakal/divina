import { parsePromisesMarkdown, type PromiseRecord } from "@getdivina/spec";

/**
 * `mode: export-pr`: the pure merge of the server export into the repo's PROMISES.md (design section 3.1).
 * Server-owned fields (promise, value, scope, source, severity, enforce, owner) and which promises exist come
 * from the server. Anchors are repo-owned: where the repo file has the promise, its anchors block is kept
 * verbatim (including no anchors at all). A promise the repo does not have yet takes the server's anchors.
 */

const SERVER_FIELDS = ["promise", "value", "scope", "source", "severity", "enforce", "owner"] as const;

interface Section { id: string; lines: string[] }

/** Split on `## id` headings outside HTML comments. Lines before the first heading are the preamble. */
function sections(markdown: string): { preamble: string[]; sections: Section[] } {
  const preamble: string[] = [];
  const found: Section[] = [];
  let current: Section | undefined;
  let inComment = false;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = !inComment && /^##(?!#)\s+(.*?)\s*$/.exec(line);
    if (heading) {
      current = { id: heading[1]!.replace(/`/g, ""), lines: [line] };
      found.push(current);
    } else (current ? current.lines : preamble).push(line);
    // Track multi-line HTML comments so a commented-out heading is not a section.
    const opens = line.lastIndexOf("<!--");
    const closes = line.lastIndexOf("-->");
    if (opens > closes) inComment = true;
    else if (closes > opens) inComment = false;
  }
  return { preamble, sections: found };
}

/** The `- anchors:` bullet and its indented children, or undefined. */
function anchorBlock(lines: string[]): { start: number; end: number } | undefined {
  const start = lines.findIndex((line) => /^[-*]\s+anchors\s*:\s*$/.test(line));
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && /^\s{2,}\S/.test(lines[end]!)) end++;
  return { start, end };
}

function stripTrailingBlank(lines: string[]): string[] {
  const out = [...lines];
  while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
  return out;
}

export function mergeExport(serverMarkdown: string, repoMarkdown: string | undefined): string {
  const server = sections(serverMarkdown);
  const repo = new Map((repoMarkdown === undefined ? [] : sections(repoMarkdown).sections).map((s) => [s.id, s]));
  const merged = server.sections.map((section) => {
    const own = repo.get(section.id);
    if (!own) return stripTrailingBlank(section.lines);
    const lines = stripTrailingBlank(section.lines);
    const serverAnchors = anchorBlock(lines);
    if (serverAnchors) lines.splice(serverAnchors.start, serverAnchors.end - serverAnchors.start);
    const repoLines = stripTrailingBlank(own.lines);
    const repoAnchors = anchorBlock(repoLines);
    if (repoAnchors) lines.push(...repoLines.slice(repoAnchors.start, repoAnchors.end));
    return lines;
  });
  return [...stripTrailingBlank(server.preamble), "", ...merged.flatMap((lines) => [...lines, ""])]
    .join("\n").replace(/^\n+/, "").replace(/\n+$/, "\n");
}

function serverFields(record: PromiseRecord): string {
  return JSON.stringify(SERVER_FIELDS.map((field) => record[field] ?? null));
}

/** True when the repo file differs from the export in server-owned fields or in which promises exist. */
export function differsInServerFields(serverMarkdown: string, repoMarkdown: string | undefined): boolean {
  if (repoMarkdown === undefined) return true;
  const repo = new Map(parsePromisesMarkdown(repoMarkdown).promises.map((record) => [record.id, record]));
  const server = parsePromisesMarkdown(serverMarkdown).promises;
  if (repo.size !== server.length) return true;
  return server.some((record) => {
    const other = repo.get(record.id);
    return !other || serverFields(other) !== serverFields(record);
  });
}

/** Ids whose server-owned fields differ, were added or were removed. Used for the PR description only. */
export function changedIds(serverMarkdown: string, repoMarkdown: string | undefined): string[] {
  const repo = new Map((repoMarkdown === undefined ? [] : parsePromisesMarkdown(repoMarkdown).promises)
    .map((record) => [record.id, record]));
  const server = new Map(parsePromisesMarkdown(serverMarkdown).promises.map((record) => [record.id, record]));
  const ids = new Set([...repo.keys(), ...server.keys()]);
  return [...ids].filter((id) => {
    const a = repo.get(id);
    const b = server.get(id);
    return !a || !b || serverFields(a) !== serverFields(b);
  }).sort();
}
