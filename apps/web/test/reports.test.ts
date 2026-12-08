import { describe, expect, it } from "vitest"
import type { HostedPromise } from "../lib/api"
import {
  coverage, csvCell, exceptionTargets, isOpenFinding, pct, summariseFindings, toCsv, toMarkdown,
  type FindingItem, type ReportData,
} from "../lib/reports"

const promise = (id: string, over: Partial<HostedPromise> = {}): HostedPromise => ({
  id, promise: `Promise ${id}`, source: "Terms 4.2", severity: "review", ...over,
})
const finding = (id: string, over: Partial<FindingItem> = {}): FindingItem => ({
  id, repo: "acme/web", prRef: `acme/web#${id}`, ref: null, headSha: null, reportedBy: "token:ci", via: "action",
  severity: "review", verdict: null, createdAt: `2026-12-0${id}T10:00:00.000Z`,
  matches: [{ promiseId: "refund-window", promiseRev: 1, reasons: [] }], approvalState: [], ...over,
})

const promises = [
  promise("a", { anchors: { files: ["src/a.ts"], confirmed: true }, enforce: true, severity: "block" }),
  promise("b", { anchors: { files: ["src/b.ts"] } }),
  promise("c"),
  promise("d", { anchors: { symbols: ["d"], confirmed: true } }),
]

describe("coverage", () => {
  it("counts confirmed, unconfirmed and unanchored promises", () => {
    const c = coverage(promises)
    expect(c).toMatchObject({ total: 4, confirmed: 2, unconfirmed: 1, none: 1, enforced: 1, confirmedPct: 50 })
    expect(c.bySeverity).toEqual({ block: 1, review: 3 })
  })
  it("handles an empty catalogue without dividing by zero", () => {
    expect(coverage([]).confirmedPct).toBe(0)
    expect(pct(1, 3)).toBe(33.3)
  })
})

describe("findings", () => {
  it("is open when it matched promises and no approval is approved", () => {
    expect(isOpenFinding(finding("1"))).toBe(true)
    expect(isOpenFinding(finding("1", { approvalState: [{ id: "x", status: "pending" }] }))).toBe(true)
    expect(isOpenFinding(finding("1", { approvalState: [{ id: "x", status: "approved" }] }))).toBe(false)
    expect(isOpenFinding(finding("1", { matches: [] }))).toBe(false)
  })
  it("summarises open findings and approval states", () => {
    const s = summariseFindings([
      finding("1", { severity: "block" }),
      finding("2", { approvalState: [{ id: "x", status: "approved" }] }),
      finding("3", { approvalState: [{ id: "y", status: "pending" }, { id: "z", status: "rejected" }] }),
    ])
    expect(s).toMatchObject({ total: 3, open: 2, bySeverity: { block: 1, review: 1 }, approvals: { approved: 1, pending: 1, rejected: 1 } })
  })
  it("picks newest PRs once each, capped, for the exceptions lookup", () => {
    const fs = [finding("1"), finding("2"), finding("2", { id: "dup" }), finding("3", { prRef: null, ref: "main" })]
    const t = exceptionTargets(fs, 5)
    expect(t.map((x) => x.prRef)).toEqual(["acme/web#2", "acme/web#1"])
    expect(exceptionTargets([finding("1"), finding("2")], 1)).toHaveLength(1)
  })
})

it("checks promises from older findings for the same selected pull request", () => {
  const newer = finding("2")
  const older = finding("1", { prRef: newer.prRef, matches: [{ promiseId: "retention", promiseRev: 1, reasons: [] }] })
  expect(exceptionTargets([newer, older], 1)).toEqual([{ prRef: "acme/web#2", promiseIds: ["refund-window", "retention"] }])
})

describe("export", () => {
  it("quotes CSV cells and neutralises spreadsheet formulas", () => {
    expect(csvCell("plain")).toBe("plain")
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"')
    expect(csvCell("=HYPERLINK(\"http://evil\")")).toBe('"\'=HYPERLINK(""http://evil"")"')
    expect(csvCell("-1+1")).toBe("'-1+1")
    expect(csvCell("@sum")).toBe("'@sum")
    expect(csvCell("  =1+1")).toBe("'  =1+1")
    expect(csvCell("＝1+1")).toBe("'＝1+1")
    expect(csvCell("\ntext")).toBe('"\'\ntext"')
    expect(csvCell(null)).toBe("")
  })

  const data: ReportData = {
    generatedAt: "2026-12-06T00:00:00.000Z", label: "acme / web", mode: "server", promises,
    coverage: coverage(promises), findings: [finding("1")], findingsTruncated: false,
    findingsSummary: summariseFindings([finding("1")]),
    exceptions: [{ prRef: "acme/web#1", promiseId: "refund-window", active: true, approvalId: "ap1", expiresAt: "2026-12-20T00:00:00.000Z", deciderRole: "admin" }],
    exceptionsChecked: 1, notes: [],
  }

  it("writes one CSV per section with a header row and CRLF endings", () => {
    const p = toCsv(data, "promises").split("\r\n")
    expect(p[0]).toBe("id,severity,owner,enforce,code_status,source,origin")
    expect(p[1]).toBe("a,block,,yes,confirmed,Terms 4.2,")
    expect(p).toHaveLength(6)
    expect(toCsv(data, "findings")).toContain("1,2026-12-01T10:00:00.000Z,acme/web#1,review,yes,refund-window,,action")
    expect(toCsv(data, "exceptions")).toContain("acme/web#1,refund-window,yes,2026-12-20T00:00:00.000Z,admin,ap1")
  })
  it("yields header-only CSV when findings are unavailable", () => {
    expect(toCsv({ ...data, findings: null }, "findings").trim().split("\r\n")).toHaveLength(1)
  })
  it("renders a Markdown report with all three sections and escapes table cells", () => {
    const md = toMarkdown({ ...data, findings: [finding("1", { matches: [{ promiseId: "a|b", promiseRev: 1, reasons: [] }] })] })
    expect(md).toContain("# Divina report: acme / web")
    expect(md).toContain("Anchors confirmed: 2 (50%)")
    expect(md).toContain("## Open findings")
    expect(md).toContain("a\\|b")
    expect(md).toContain("## Exceptions")
    expect(md).toContain("1 active of 1 checked")
  })
  it("renders external text as literal text in Markdown cells and notes", () => {
    const md = toMarkdown({ ...data, findings: [finding("1", { prRef: null, ref: "<em>release</em> [draft]" })], notes: ["<em>Unavailable</em>"] })
    expect(md).toContain("&lt;em&gt;release&lt;/em&gt; \\[draft\\]")
    expect(md).toContain("- &lt;em&gt;Unavailable&lt;/em&gt;")
  })
  it("says so when findings and exceptions are not available", () => {
    const md = toMarkdown({ ...data, findings: null, findingsSummary: null, exceptions: null, notes: ["Findings are hidden."] })
    expect(md.match(/_Not available\._/g)).toHaveLength(2)
    expect(md).toContain("- Findings are hidden.")
  })
})
