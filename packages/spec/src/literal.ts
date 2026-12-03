import { globProblem } from "./glob.js";

/**
 * Literal anchor grammar:
 *
 *   <text> [near <word>|<word>...] [in <glob>]
 *
 * - `text` is a single value (backticks for several words) that appears in code, matched as a whole word.
 * - `near` (optional): the same changed line must also contain one of the
 *   words, case-insensitively (substring, so `refund` matches `REFUND_DAYS`).
 * - `in` (optional): only count the match in files matching the glob.
 * - Wrap any part in backticks to protect spaces, commas or the words
 *   `near` / `in`:  `` `grace period` near `a, b` in `src/{x,y}/**` ``
 */
export interface LiteralAnchor {
  text: string;
  /** Lower-cased words; empty means no `near` constraint. */
  near: string[];
  /** Glob restricting which files the literal counts in. */
  in?: string;
}

interface Token {
  value: string;
  quoted: boolean;
}

function tokenize(raw: string): Token[] {
  const tokens: Token[] = [];
  let cur = "";
  let quoted = false;
  let inTicks = false;
  const flush = () => {
    if (cur !== "" || quoted) tokens.push({ value: cur, quoted });
    cur = "";
    quoted = false;
  };
  for (const ch of raw) {
    if (ch === "`") {
      inTicks = !inTicks;
      quoted = true;
    } else if (!inTicks && /\s/.test(ch)) flush();
    else cur += ch;
  }
  if (inTicks) throw new Error(`unclosed backtick in literal anchor "${raw}"`);
  flush();
  return tokens;
}

/** Parse one literal anchor string. @throws Error describing the syntax problem. */
export function parseLiteralAnchor(raw: string): LiteralAnchor {
  const tokens = tokenize(raw);
  const isKw = (t: Token | undefined, kw: string) => t !== undefined && !t.quoted && t.value === kw;
  if (tokens.length === 0 || tokens[0]!.value === "") throw new Error(`literal anchor "${raw}" has no text`);
  // The text is exactly one token; multi-word text needs backticks. This keeps
  // typos like "30 nera refund" from silently becoming a different anchor.
  let i = 1;
  const out: LiteralAnchor = { text: tokens[0]!.value, near: [] };
  let sawNear = false;
  while (i < tokens.length) {
    const kw = tokens[i]!;
    const arg = tokens[i + 1];
    if (isKw(kw, "near") || isKw(kw, "in")) {
      if (!arg || arg.value === "") throw new Error(`"${kw.value}" in literal anchor "${raw}" needs a value`);
      if (kw.value === "near") {
        if (sawNear) throw new Error(`literal anchor "${raw}" has more than one "near"`);
        sawNear = true;
        out.near = arg.value.split("|").map((w) => w.trim().toLowerCase()).filter(Boolean);
        if (out.near.length === 0) throw new Error(`"near" in literal anchor "${raw}" needs at least one word`);
      } else {
        if (out.in !== undefined) throw new Error(`literal anchor "${raw}" has more than one "in"`);
        const problem = globProblem(arg.value);
        if (problem) throw new Error(`"in" in literal anchor "${raw.length > 80 ? raw.slice(0, 80) + "..." : raw}": ${problem}`);
        out.in = arg.value;
      }
      i += 2;
    } else {
      throw new Error(`unexpected "${kw.value}" in literal anchor "${raw}" (use \`near\`/\`in\`, or backticks around the text)`);
    }
  }
  return out;
}
