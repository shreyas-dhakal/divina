import { mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { filterPromises, loadPromises, promisesPath } from "../lib/promises"

const example = path.resolve(__dirname, "../../../examples/PROMISES.md")

function tmpFile(text: string): string {
  const f = path.join(mkdtempSync(path.join(os.tmpdir(), "divina-web-")), "PROMISES.md")
  writeFileSync(f, text)
  return f
}

describe("promisesPath", () => {
  it("defaults to the repo example, relative to apps/web", () => {
    expect(promisesPath({}, "/r/apps/web")).toBe("/r/examples/PROMISES.md")
  })
  it("honours DIVINA_PROMISES", () => {
    expect(promisesPath({ DIVINA_PROMISES: "/x/P.md" }, "/r/apps/web")).toBe("/x/P.md")
  })
})

describe("loadPromises", () => {
  it("parses the example file", () => {
    const r = loadPromises(example)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.promises.map((p) => p.id)).toContain("refund-window-annual")
      expect(r.errors).toEqual([])
    }
  })
  it("reports a missing file instead of throwing", () => {
    const r = loadPromises("/nonexistent/PROMISES.md")
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toMatch(/Cannot read file/)
  })
  it("returns parser errors with line numbers for an invalid file", () => {
    const r = loadPromises(tmpFile("## Bad Id\n- promise: x\n"))
    expect(r.ok).toBe(false)
    expect(r.errors.length).toBeGreaterThan(0)
    expect(r.errors[0]!.line).toBeGreaterThan(0)
  })
})

describe("filterPromises", () => {
  const r = loadPromises(example)
  const all = r.ok ? r.promises : []
  it("filters by severity", () => {
    const review = filterPromises(all, { severity: "review" })
    expect(review.length).toBeGreaterThan(0)
    expect(review.every((p) => p.severity === "review")).toBe(true)
  })
  it("searches id, promise text, source and owner case-insensitively", () => {
    expect(filterPromises(all, { q: "REFUND" }).map((p) => p.id)).toContain("refund-window-annual")
    expect(filterPromises(all, { q: "zzz-no-match" })).toEqual([])
  })
})
