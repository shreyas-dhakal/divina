import { describe, expect, it } from "vitest"
import { codeStatus, describeLiteral, literalSentence } from "../lib/anchors"

describe("literal anchor display", () => {
  it("renders text, near words and in-glob", () => {
    const v = describeLiteral("30 near refund|window in src/billing/**")
    expect(v).toMatchObject({ text: "30", near: ["refund", "window"], in: "src/billing/**" })
    expect(literalSentence(v)).toBe('"30" near refund or window in src/billing/**')
  })
  it("renders text only", () => {
    expect(literalSentence(describeLiteral("90"))).toBe('"90"')
  })
  it("handles backticked multi-word text", () => {
    expect(literalSentence(describeLiteral("`grace period` in src/x/**"))).toBe('"grace period" in src/x/**')
  })
  it("keeps the raw text and the error for a bad literal", () => {
    const v = describeLiteral("30 nera refund")
    expect(v.error).toMatch(/unexpected "nera"/)
    expect(literalSentence(v)).toBe("30 nera refund")
  })
})

describe("codeStatus", () => {
  const base = { id: "x", promise: "p", source: "s", severity: "info" as const }
  it("none without anchors, or with only ignore", () => {
    expect(codeStatus(base)).toBe("none")
    expect(codeStatus({ ...base, anchors: { ignore: ["a"] } })).toBe("none")
  })
  it("unconfirmed vs confirmed", () => {
    expect(codeStatus({ ...base, anchors: { files: ["a/**"] } })).toBe("unconfirmed")
    expect(codeStatus({ ...base, anchors: { files: ["a/**"], confirmed: true } })).toBe("confirmed")
  })
})
