import { describe, expect, it } from "vitest"
import path from "node:path"
import { loadDoc, rewriteHref, slugify, headingId, DOCS } from "../lib/docs"

describe("slugify", () => {
  it("matches GitHub-style anchors", () => {
    expect(slugify("Writing good anchors")).toBe("writing-good-anchors")
    expect(slugify("1. Create PROMISES.md")).toBe("1-create-promisesmd")
    expect(headingId("format", "Literal anchors")).toBe("format-literal-anchors")
  })
})

describe("rewriteHref", () => {
  it("keeps external links and prefixes in-page anchors", () => {
    expect(rewriteHref("https://example.com/x", "quickstart")).toBe("https://example.com/x")
    expect(rewriteHref("#fields", "format")).toBe("#format-fields")
  })
  it("turns links between the rendered docs into anchors", () => {
    expect(rewriteHref("promises-format.md", "quickstart")).toBe("#format")
    expect(rewriteHref("promises-format.md#writing-good-anchors", "quickstart")).toBe(
      "#format-writing-good-anchors"
    )
    expect(rewriteHref("quickstart.md", "format")).toBe("#quickstart")
  })
  it("sends other repo files to GitHub", () => {
    expect(rewriteHref("../examples/PROMISES.md", "quickstart")).toBe(
      "https://github.com/shreyas-dhakal/divina/blob/main/examples/PROMISES.md"
    )
    expect(rewriteHref("agents/README.md", "quickstart")).toBe(
      "https://github.com/shreyas-dhakal/divina/blob/main/docs/agents/README.md"
    )
  })
  it("drops unsafe or escaping links", () => {
    expect(rewriteHref("javascript:alert(1)", "quickstart")).toBeUndefined()
    expect(rewriteHref("data:text/html,x", "quickstart")).toBeUndefined()
    expect(rewriteHref("//evil.example", "quickstart")).toBeUndefined()
    expect(rewriteHref("../../../etc/passwd", "quickstart")).toBeUndefined()
    expect(rewriteHref(undefined, "quickstart")).toBeUndefined()
  })
})

describe("loadDoc", () => {
  it("reads the repo docs", async () => {
    process.env.DIVINA_DOCS_DIR = path.resolve(__dirname, "../../../docs")
    for (const d of DOCS) expect((await loadDoc(d.file)).length).toBeGreaterThan(100)
  })
})
