/** Convert Notion blocks (already fetched, with `children` attached) to markdown. */

export interface NotionBlock {
  id: string;
  type: string;
  has_children?: boolean;
  children?: NotionBlock[];
  [key: string]: unknown;
}

interface RichText {
  type?: string;
  plain_text?: string;
  href?: string | null;
  annotations?: { bold?: boolean; italic?: boolean; strikethrough?: boolean; code?: boolean };
  mention?: { type?: string };
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

export function richTextToMarkdown(rich: unknown): string {
  if (!Array.isArray(rich)) return "";
  return (rich as RichText[])
    .map((rt) => {
      // User mentions carry a person's name; keep the data minimal.
      let text = rt.type === "mention" && rt.mention?.type === "user" ? "@user" : (rt.plain_text ?? "");
      if (!text) return "";
      const a = rt.annotations ?? {};
      if (a.code) text = `\`${text}\``;
      if (a.bold) text = `**${text}**`;
      if (a.italic) text = `*${text}*`;
      if (a.strikethrough) text = `~~${text}~~`;
      if (rt.href) text = `[${text}](${rt.href})`;
      return text;
    })
    .join("");
}

export function richTextToPlain(rich: unknown): string {
  if (!Array.isArray(rich)) return "";
  return (rich as RichText[]).map((rt) => rt.plain_text ?? "").join("");
}

function prefixLines(text: string, prefix: string): string[] {
  return text.split("\n").map((l) => `${prefix}${l}`.trimEnd());
}

function renderTable(block: NotionBlock): string[] {
  const rows = (block.children ?? []).filter((c) => c.type === "table_row");
  if (rows.length === 0) return [];
  const cells = rows.map((r) => {
    const raw = asRecord(r.table_row).cells;
    const cols = Array.isArray(raw) ? raw : [];
    return cols.map((c) => richTextToMarkdown(c).replace(/\|/g, "\\|").replace(/\n/g, " "));
  });
  const width = Math.max(...cells.map((r) => r.length), 1);
  const pad = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  const hasHeader = asRecord(block.table).has_column_header === true;
  const header = hasHeader ? cells[0]! : Array.from({ length: width }, () => "");
  const body = hasHeader ? cells.slice(1) : cells;
  return [pad(header), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...body.map(pad)];
}

function renderBlock(block: NotionBlock, indent: string): string[] {
  const data = asRecord(block[block.type]);
  const text = richTextToMarkdown(data.rich_text);
  const children = block.children ?? [];
  const nested = (childIndent: string) => renderBlocks(children, childIndent);

  switch (block.type) {
    case "paragraph":
      return [...(text ? prefixLines(text, indent) : []), ...nested(indent)];
    case "heading_1":
    case "heading_2":
    case "heading_3": {
      const level = Number(block.type.slice(-1));
      return [`${indent}${"#".repeat(level)} ${text}`.trimEnd(), ...nested(indent)];
    }
    case "bulleted_list_item":
      return [`${indent}- ${text}`.trimEnd(), ...nested(`${indent}  `)];
    case "numbered_list_item":
      // Numbering is applied by renderBlocks.
      return [`${indent}1. ${text}`.trimEnd(), ...nested(`${indent}   `)];
    case "to_do":
      return [`${indent}- [${data.checked === true ? "x" : " "}] ${text}`.trimEnd(), ...nested(`${indent}  `)];
    case "toggle":
      return [`${indent}- **${text}**`.trimEnd(), ...nested(`${indent}  `)];
    case "quote":
      return [...prefixLines(text, `${indent}> `), ...nested(`${indent}> `)];
    case "callout": {
      const icon = asRecord(data.icon);
      const emoji = typeof icon.emoji === "string" ? `${icon.emoji} ` : "";
      return [...prefixLines(`${emoji}${text}`, `${indent}> `), ...nested(`${indent}> `)];
    }
    case "code": {
      const lang = typeof data.language === "string" && data.language !== "plain text" ? data.language : "";
      return [`${indent}\`\`\`${lang}`, ...richTextToPlain(data.rich_text).split("\n").map((l) => `${indent}${l}`), `${indent}\`\`\``];
    }
    case "divider":
      return [`${indent}---`];
    case "equation":
      return typeof data.expression === "string" ? [`${indent}$$${data.expression}$$`] : [];
    case "table":
      return renderTable(block).map((l) => `${indent}${l}`);
    case "child_page":
      return typeof data.title === "string" ? [`${indent}[Subpage: ${data.title}]`] : [];
    case "child_database":
      return typeof data.title === "string" ? [`${indent}[Database: ${data.title}]`] : [];
    case "bookmark":
    case "embed":
    case "link_preview": {
      const url = typeof data.url === "string" ? data.url : "";
      return url ? [`${indent}<${url}>`] : [];
    }
    case "synced_block":
    case "column_list":
    case "column":
      return nested(indent);
    default:
      // Unsupported (images, files, ...): keep any text and children, drop binary references.
      return [...(text ? prefixLines(text, indent) : []), ...nested(indent)];
  }
}

export function renderBlocks(blocks: NotionBlock[], indent = ""): string[] {
  const out: string[] = [];
  let number = 0;
  let prevType = "";
  for (const block of blocks) {
    number = block.type === "numbered_list_item" ? (prevType === "numbered_list_item" ? number + 1 : 1) : 0;
    prevType = block.type;
    const lines = renderBlock(block, indent);
    if (block.type === "numbered_list_item" && lines.length > 0) {
      lines[0] = lines[0]!.replace(`${indent}1. `, `${indent}${number}. `);
    }
    if (lines.length === 0) continue;
    const isList = ["bulleted_list_item", "numbered_list_item", "to_do"].includes(block.type);
    const prevWasList = out.length > 0 && isListLine(out[out.length - 1]!);
    if (out.length > 0 && !(isList && prevWasList)) out.push("");
    out.push(...lines);
  }
  return out;
}

function isListLine(line: string): boolean {
  return /^\s*(- |\d+\. )/.test(line);
}

export function blocksToMarkdown(blocks: NotionBlock[]): string {
  return renderBlocks(blocks).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
