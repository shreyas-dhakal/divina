import { isDeepStrictEqual } from "node:util";
import type { AnchorSuggestion } from "@getdivina/core";
import { parsePromisesMarkdown, type PromiseRecord } from "@getdivina/spec";

export const anchorLists = ["files", "symbols", "keys", "literals", "ignore"] as const;

export function parseMarkdown(text: string): PromiseRecord[] {
  const { promises, errors } = parsePromisesMarkdown(text);
  if (errors.length) {
    throw new Error(errors.map(({ line, message }) => `PROMISES.md:${line}: ${message}`).join("\n"));
  }
  return promises;
}

function formatAnchor(anchor: string, literal: boolean): string {
  if (/[\r\n]/.test(anchor) || (!literal && anchor.includes("`"))) {
    throw new Error(`Cannot represent anchor ${JSON.stringify(anchor)} in PROMISES.md.`);
  }
  return !literal && (anchor.includes(",") || anchor !== anchor.trim()) ? "`" + anchor + "`" : anchor;
}

/** Edit only the lines needed for one promise, using the parser's heading and bullet rules. */
export function mergeAnchors(
  markdown: string, promises: PromiseRecord[], promise: PromiseRecord, suggestion: AnchorSuggestion,
): { markdown: string; diff: string } {
  const anchors = { ...promise.anchors };
  const additions = anchorLists.flatMap((key) => {
    const existing = anchors[key] ?? [];
    const added = suggestion[key].filter((anchor) => !existing.includes(anchor));
    if (added.length === 0) return [];
    anchors[key] = [...existing, ...added];
    return [{ key, value: added.map((anchor) => formatAnchor(anchor, key === "literals")).join(", ") }];
  });
  if (additions.length === 0) return { markdown, diff: "" };

  // Mask comment characters without moving raw line offsets. The parser skips these same comments.
  const mask = "\0";
  const raw = markdown.split("\n");
  const masked = markdown.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, mask)).split("\n");
  const clean = masked.map((line) => line.replaceAll(mask, ""));
  const heading = /^##(?!#)\s+(.*?)\s*$/;
  const start = clean.findIndex((line) => heading.exec(line)?.[1]?.replaceAll("`", "") === promise.id);
  if (start === -1) throw new Error(`Cannot locate promise ${JSON.stringify(promise.id)} in PROMISES.md.`);

  let lastTop = start;
  let block = -1;
  const fields = new Map<string, number>();
  for (let i = start + 1; i < clean.length && !heading.test(clean[i]!); i++) {
    const bullet = /^(\s*)[-*]\s+([A-Za-z_][\w-]*)\s*:/.exec(clean[i]!);
    if (!bullet) continue;
    if (bullet[1]!.length < 2) {
      lastTop = i;
      if (bullet[2] === "anchors") block = i;
    } else if (lastTop === block) {
      fields.set(bullet[2]!, i);
    }
  }

  const changes = new Map<number, string>();
  // Map an offset in visible text back into the original line, skipping comments.
  function rawColumn(line: number, offset: number): number {
    const text = masked[line]!;
    for (let column = 0; column < text.length; column++) {
      if (text[column] !== mask && offset-- === 0) return column;
    }
    return text.length;
  }
  const newFields: string[] = [];
  for (const { key, value } of additions) {
    const line = fields.get(key);
    if (line === undefined) {
      newFields.push(`  - ${key}: ${value}`);
      continue;
    }
    const column = rawColumn(line, clean[line]!.trimEnd().length - 1) + 1;
    const separator = (promise.anchors?.[key]?.length ?? 0) > 0 ? ", " : " ";
    changes.set(line, raw[line]!.slice(0, column) + separator + value + raw[line]!.slice(column));
  }

  if (newFields.length) {
    const line = block === -1 ? lastTop : block;
    if (block === -1) newFields.unshift("- anchors:");
    const body = raw[line]!.replace(/\r$/, "");
    const eol = raw[line]!.endsWith("\r") || (line === raw.length - 1 && markdown.includes("\r\n")) ? "\r\n" : "\n";
    // Insert ahead of a comment that continues onto the next line, so it cannot hide the new fields.
    const column = masked[line]!.endsWith(mask) && !body.trimEnd().endsWith("-->")
      ? rawColumn(line, clean[line]!.trimEnd().length - 1) + 1
      : body.length;
    changes.set(line, raw[line]!.slice(0, column) + eol + newFields.join(eol) + raw[line]!.slice(column));
  }

  if (anchors.confirmed === true) {
    const line = fields.get("confirmed")!;
    const valueStart = clean[line]!.trimEnd().length - "true".length;
    const columns = Array.from("true", (_, offset) => rawColumn(line, valueStart + offset));
    changes.set(line, raw[line]!.split("").map((char, index) =>
      index === columns[0] ? "false" : columns.includes(index) ? "" : char,
    ).join(""));
    anchors.confirmed = false;
  }

  const edited = raw.map((line, index) => changes.get(index) ?? line).join("\n");
  const expected = promises.map((record) => record.id === promise.id ? { ...record, anchors } : record);
  if (!isDeepStrictEqual(parseMarkdown(edited), expected)) {
    throw new Error("Cannot represent the suggested anchors in PROMISES.md without changing parsed values.");
  }

  const diff = ["--- a/PROMISES.md", "+++ b/PROMISES.md"];
  let offset = 0;
  for (const [line, replacement] of [...changes].sort(([a], [b]) => a - b)) {
    const added = replacement.split("\n");
    if (line < raw.length - 1 && added.length > 1 && added[0] === raw[line]) {
      diff.push(`@@ -${line + 1},0 +${line + 2 + offset},${added.length - 1} @@`);
      diff.push(...added.slice(1).map((text) => "+" + text.replace(/\r$/, "")));
      offset += added.length - 1;
      continue;
    }
    diff.push(`@@ -${line + 1} +${line + 1 + offset},${added.length} @@`);
    diff.push("-" + raw[line]!.replace(/\r$/, ""), ...added.map((text) => "+" + text.replace(/\r$/, "")));
    if (line === raw.length - 1) {
      diff.splice(diff.length - added.length, 0, "\\ No newline at end of file");
      diff.push("\\ No newline at end of file");
    }
    offset += added.length - 1;
  }
  return { markdown: edited, diff: diff.join("\n") + "\n" };
}
