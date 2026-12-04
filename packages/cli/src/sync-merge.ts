import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type PromiseRecord } from "@getdivina/spec";
import { parseMarkdown } from "./anchor-editor.js";

export const businessFields = ["promise", "value", "scope", "source", "severity", "enforce", "owner"] as const;

interface Section {
  lastField: number;
  anchors: number[];
  revision?: string;
}

function layout(markdown: string) {
  const lines = markdown.split(/\r?\n/);
  const visible = markdown.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, "")).split(/\r?\n/);
  const sections = new Map<string, Section>();
  let section: Section | undefined;
  let inAnchors = false;
  for (const [index, line] of visible.entries()) {
    const heading = /^##(?!#)\s+(.*?)\s*$/.exec(line);
    if (heading) {
      const revision = /^<!-- divina:sync rev=(\d+) base=[a-f0-9]+ -->$/.exec(lines[index + 1] ?? "")?.[1];
      section = { lastField: index, anchors: [], revision };
      sections.set(heading[1]!.replaceAll("`", ""), section);
      inAnchors = false;
      continue;
    }
    const bullet = /^(\s*)[-*]\s+([A-Za-z_][\w-]*)\s*:/.exec(line);
    if (!section || !bullet) continue;
    if (bullet[1]!.length < 2) {
      inAnchors = bullet[2] === "anchors";
      if (!inAnchors) section.lastField = index;
    }
    if (inAnchors) section.anchors.push(index);
  }
  return { lines, visible, sections };
}

/** Keep server sections and their business fields, replacing anchors for matching repo IDs. */
export function mergeSyncMarkdown(server: string, local: string): string {
  const serverRecords = parseMarkdown(server);
  const localRecords = new Map(parseMarkdown(local).map((record) => [record.id, record]));
  const remote = layout(server);
  const repo = layout(local);
  const removes = new Set<number>();
  const inserts = new Map<number, string[]>();
  const expected = serverRecords.map((record) => {
    const localRecord = localRecords.get(record.id);
    if (!localRecord || isDeepStrictEqual(record.anchors, localRecord.anchors)) return record;

    const target = remote.sections.get(record.id)!;
    const source = repo.sections.get(record.id)!;
    target.anchors.forEach((line) => removes.add(line));
    inserts.set(target.lastField, source.anchors.map((line) => repo.visible[line]!));
    const { anchors: _anchors, ...business } = record;
    return localRecord.anchors ? { ...business, anchors: localRecord.anchors } : business;
  });
  if (!inserts.size) return server;

  const merged = remote.lines.flatMap((line, index) =>
    removes.has(index) ? [] : [line, ...(inserts.get(index) ?? [])],
  ).join(server.includes("\r\n") ? "\r\n" : "\n");
  if (!isDeepStrictEqual(parseMarkdown(merged), expected)) {
    throw new Error("Could not preserve the repository anchors in the server export.");
  }
  return merged;
}

function fingerprint(value: unknown): string {
  const json = JSON.stringify(value ?? null, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item);
  return createHash("sha256").update(json).digest("hex");
}

export interface PromiseFingerprint {
  business: string[];
  anchors: string;
  revision?: string;
}

export function fingerprintRecord(record: PromiseRecord): PromiseFingerprint {
  return { business: businessFields.map((field) => fingerprint(record[field])), anchors: fingerprint(record.anchors) };
}

export function syncSnapshot(markdown: string): Map<string, PromiseFingerprint> {
  const { sections } = layout(markdown);
  return new Map(parseMarkdown(markdown).map((record) =>
    [record.id, { ...fingerprintRecord(record), revision: sections.get(record.id)?.revision }]));
}
