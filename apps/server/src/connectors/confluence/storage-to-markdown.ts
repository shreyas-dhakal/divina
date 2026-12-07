/**
 * Small private converter from Confluence storage-format XHTML to markdown text.
 * It is deliberately lossy: it keeps headings, paragraphs, lists, tables, emphasis, code and links,
 * and drops images, attachments and unknown macros (keeping their text content where there is any).
 */

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
  ndash: "–", mdash: "—", hellip: "…", bull: "•", middot: "·", copy: "©", reg: "®", trade: "™",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

type Tok =
  | { t: "text"; v: string }
  | { t: "open" | "close" | "self"; name: string; attrs: Record<string, string> };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w:-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ t: "text", v: decodeEntities(src.slice(last, m.index)) });
    last = re.lastIndex;
    if (m[1] !== undefined) {
      out.push({ t: "text", v: m[1] });
      continue;
    }
    if (m[3] === undefined) continue; // comment
    const name = m[3].toLowerCase();
    const attrs: Record<string, string> = {};
    for (const a of (m[4] ?? "").matchAll(/([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      attrs[a[1]!.toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "");
    }
    const selfClosing = m[5] === "/" || name === "br" || name === "hr";
    out.push({ t: m[2] ? "close" : selfClosing ? "self" : "open", name, attrs });
  }
  if (last < src.length) out.push({ t: "text", v: decodeEntities(src.slice(last)) });
  return out;
}

const DROP = new Set(["ac:image", "ac:parameter", "ac:structured-macro-metadata", "ac:task-id", "ac:placeholder", "ri:attachment", "script", "style"]);

export function storageToMarkdown(storage: string): string {
  const toks = tokenize(storage);
  let out = "";
  const lists: Array<{ ordered: boolean; n: number }> = [];
  const hrefs: string[] = [];
  let dropDepth = 0;
  let dropName = "";
  let pre = 0;
  let table: string[][] | null = null;
  let cell: string | null = null;
  let cellBuf = "";
  const macros: string[] = [];

  const emit = (s: string): void => {
    if (cell !== null) cellBuf += s;
    else out += s;
  };
  const block = (): void => {
    if (cell !== null) return;
    out = out.replace(/[ \t]+$/, "");
    if (out && !out.endsWith("\n\n")) out += out.endsWith("\n") ? "\n" : "\n\n";
  };
  const line = (): void => {
    if (cell !== null) {
      cellBuf += " ";
      return;
    }
    if (out && !out.endsWith("\n")) out += "\n";
  };

  for (const k of toks) {
    if (dropDepth) {
      if (k.t === "open" && k.name === dropName) dropDepth++;
      else if (k.t === "close" && k.name === dropName) dropDepth--;
      continue;
    }
    if (k.t === "text") {
      if (pre) emit(k.v);
      else {
        const v = k.v.replace(/\s+/g, " ");
        if (v.trim() || (v === " " && out && !/\s$/.test(cell !== null ? cellBuf : out))) emit(v);
      }
      continue;
    }
    if (DROP.has(k.name)) {
      if (k.t === "open") {
        dropDepth = 1;
        dropName = k.name;
      }
      continue;
    }
    const n = k.name;
    const open = k.t === "open";
    const close = k.t === "close";
    if (/^h[1-6]$/.test(n)) {
      if (open) {
        block();
        emit("#".repeat(Number(n[1])) + " ");
      } else if (close) block();
    } else if (n === "p" || n === "div" || n === "blockquote") {
      if (open || close) block();
      if (n === "blockquote" && open) emit("> ");
    } else if (n === "br") line();
    else if (n === "hr") {
      block();
      emit("---");
      block();
    } else if (n === "ul" || n === "ol") {
      if (open) {
        if (!lists.length) block();
        lists.push({ ordered: n === "ol", n: 0 });
      } else if (close) {
        lists.pop();
        if (!lists.length) block();
      }
    } else if (n === "li") {
      if (open) {
        line();
        const l = lists[lists.length - 1];
        if (l) l.n++;
        emit("  ".repeat(Math.max(0, lists.length - 1)) + (l?.ordered ? `${l.n}. ` : "- "));
      }
    } else if (n === "strong" || n === "b") emit("**");
    else if (n === "em" || n === "i") emit("_");
    else if (n === "code") emit("`");
    else if (n === "pre") {
      if (open) {
        block();
        emit("```\n");
        pre++;
      } else if (close) {
        pre = Math.max(0, pre - 1);
        line();
        emit("```");
        block();
      }
    } else if (n === "a") {
      if (open) {
        hrefs.push(k.attrs["href"] ?? "");
        emit("[");
      } else if (close) {
        const h = hrefs.pop();
        emit(h ? `](${h})` : "]");
      }
    } else if (n === "ac:structured-macro") {
      if (open) macros.push(k.attrs["ac:name"] ?? "");
      else if (close) macros.pop();
      // code macros: body is in ac:plain-text-body CDATA; render as fenced block
      if (open && k.attrs["ac:name"] === "code") {
        block();
        emit("```\n");
        pre++;
      } else if (close && pre) {
        pre = Math.max(0, pre - 1);
        line();
        emit("```");
        block();
      }
    } else if (n === "ri:page") {
      // ac:link target: use the page title as link text when the link has no body
      if (k.attrs["ri:content-title"]) emit(k.attrs["ri:content-title"]);
    } else if (n === "table") {
      if (open) {
        block();
        table = [];
      } else if (close && table) {
        const rows = table.filter((r) => r.length);
        if (rows.length) {
          const w = Math.max(...rows.map((r) => r.length));
          const fmt = (r: string[]): string => `| ${Array.from({ length: w }, (_, i) => r[i] ?? "").join(" | ")} |`;
          out += fmt(rows[0]!) + "\n" + `|${" --- |".repeat(w)}\n` + rows.slice(1).map(fmt).join("\n");
          block();
        }
        table = null;
      }
    } else if (n === "tr") {
      if (open && table) table.push([]);
    } else if (n === "td" || n === "th") {
      if (open) {
        cell = "";
        cellBuf = "";
      } else if (close && cell !== null) {
        table?.[table.length - 1]?.push(cellBuf.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim());
        cell = null;
        cellBuf = "";
      }
    }
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
