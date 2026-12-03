export interface Chunk {
  index: number;
  /** Offsets into the source: source.slice(start, end) === text. */
  start: number;
  end: number;
  text: string;
  /** Heading / clause labels of the sections in this chunk, in order. */
  locators: string[];
}

export interface Section {
  start: number;
  end: number;
  /** Clause number, e.g. "4.2", when the heading line starts with one. */
  number?: string;
  heading: string;
  /** Label used as a locator: "§4.2 Refunds". */
  locator: string;
}

export interface ChunkOptions {
  /** Soft cap on chunk size in characters. Default 6000. */
  maxChars?: number;
}

const MD_HEADING = /^(#{1,6})\s+(.*\S)\s*$/;
// "4.2 Refunds", "4.2. Refunds", "4) Refunds", "§4.2 Refunds", "Section 4.2: Refunds", "Article 3 - Fees"
const CLAUSE = /^(?:§\s*|(?:section|article|clause)\s+)?(\d+(?:\.\d+)*)[.):]?\s+(\S.*)$/i;

/** Split text into sections at markdown headings and numbered clause lines. Offsets are exact. */
export function splitSections(text: string): Section[] {
  const starts: { at: number; number?: string; heading: string }[] = [];
  let pos = 0;
  for (const line of text.split("\n")) {
    const md = MD_HEADING.exec(line);
    if (md) {
      const inner = md[2]!;
      const num = CLAUSE.exec(inner);
      starts.push({ at: pos, number: num?.[1], heading: num ? num[2]! : inner });
    } else {
      const c = CLAUSE.exec(line.trim());
      if (c && line.trim().length <= 200) starts.push({ at: pos, number: c[1], heading: c[2]! });
    }
    pos += line.length + 1;
  }
  const sections: Section[] = [];
  const mk = (s: { at: number; number?: string; heading: string } | undefined, start: number, end: number): Section => ({
    start,
    end,
    number: s?.number,
    heading: s?.heading ?? "",
    locator: s ? `${s.number ? `§${s.number} ` : ""}${shorten(s.heading)}`.trim() : "",
  });
  if (starts.length === 0 || starts[0]!.at > 0) sections.push(mk(undefined, 0, starts[0]?.at ?? text.length));
  starts.forEach((s, i) => sections.push(mk(s, s.at, starts[i + 1]?.at ?? text.length)));
  return sections.filter((s) => s.end > s.start);
}

function shorten(s: string): string {
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
}

/** Split one oversized section at blank lines, then at line breaks, then hard. */
function splitLarge(text: string, start: number, end: number, max: number): [number, number][] {
  const out: [number, number][] = [];
  let cur = start;
  while (cur < end) {
    if (end - cur <= max) {
      out.push([cur, end]);
      break;
    }
    const window = text.slice(cur, cur + max);
    let cut = window.lastIndexOf("\n\n");
    if (cut <= 0) cut = window.lastIndexOf("\n");
    cut = cut > 0 ? cur + cut + 1 : cur + max;
    out.push([cur, cut]);
    cur = cut;
  }
  return out;
}

/**
 * Chunk a document for extraction. Chunk boundaries fall on section boundaries where possible, so a clause is
 * never split across chunks unless it alone exceeds maxChars. Chunks are contiguous and cover the whole text.
 */
export function chunkDocument(text: string, opts: ChunkOptions = {}): Chunk[] {
  const max = opts.maxChars ?? 6000;
  const pieces: { start: number; end: number; locator: string }[] = [];
  for (const sec of splitSections(text)) {
    for (const [s, e] of splitLarge(text, sec.start, sec.end, max)) pieces.push({ start: s, end: e, locator: sec.locator });
  }
  const chunks: Chunk[] = [];
  let cur: { start: number; end: number; locators: string[] } | undefined;
  const flush = () => {
    if (cur) {
      chunks.push({ index: chunks.length, start: cur.start, end: cur.end, text: text.slice(cur.start, cur.end), locators: cur.locators });
      cur = undefined;
    }
  };
  for (const p of pieces) {
    if (cur && p.end - cur.start > max) flush();
    if (!cur) cur = { start: p.start, end: p.end, locators: [] };
    else cur.end = p.end;
    if (p.locator && !cur.locators.includes(p.locator)) cur.locators.push(p.locator);
  }
  flush();
  return chunks;
}

/** Locator of the section containing `offset`, or undefined. */
export function locatorAt(text: string, offset: number): string | undefined {
  let found: string | undefined;
  for (const s of splitSections(text)) {
    if (s.start <= offset && offset < s.end) found = s.locator || undefined;
  }
  return found;
}
