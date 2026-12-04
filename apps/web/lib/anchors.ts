import { parseLiteralAnchor, type PromiseRecord } from "@getdivina/spec"

export interface LiteralView {
  raw: string
  /** Present when the literal parsed. */
  text?: string
  near?: string[]
  in?: string
  /** Present when it did not parse. */
  error?: string
}

export function describeLiteral(raw: string): LiteralView {
  try {
    const l = parseLiteralAnchor(raw)
    return { raw, text: l.text, near: l.near, in: l.in }
  } catch (e) {
    return { raw, error: (e as Error).message }
  }
}

/** A readable one-liner: `"30" near refund or window, in src/billing/**`. */
export function literalSentence(v: LiteralView): string {
  if (v.error !== undefined || v.text === undefined) return v.raw
  const parts = [`"${v.text}"`]
  if (v.near && v.near.length > 0) parts.push(`near ${v.near.join(" or ")}`)
  if (v.in) parts.push(`in ${v.in}`)
  return parts.join(" ")
}

export type CodeStatus = "confirmed" | "unconfirmed" | "none"

export function hasAnchors(p: PromiseRecord): boolean {
  const a = p.anchors
  if (!a) return false
  return [a.files, a.symbols, a.keys, a.literals].some((l) => l && l.length > 0)
}

export function codeStatus(p: PromiseRecord): CodeStatus {
  if (!hasAnchors(p)) return "none"
  return p.anchors?.confirmed ? "confirmed" : "unconfirmed"
}
