import { describe, expect, it } from "vitest"

import { explainErrorCode, formatDuration, statusInfo } from "../lib/connector-status"

describe("status mapping", () => {
  it("maps each status to a word and a symbol, not just a tone", () => {
    expect(statusInfo(null)).toMatchObject({ label: "Never synced", tone: "neutral" })
    expect(statusInfo("running")).toMatchObject({ label: "Running", tone: "active" })
    expect(statusInfo("succeeded")).toMatchObject({ label: "Succeeded", tone: "good" })
    expect(statusInfo("failed")).toMatchObject({ label: "Failed", tone: "bad" })
    for (const s of [null, "running", "succeeded", "failed"]) {
      const i = statusInfo(s)
      expect(i.symbol).not.toBe("")
      expect(i.label).not.toBe("")
    }
  })

  it("shows an unknown status as it is", () => {
    expect(statusInfo("partial")).toMatchObject({ label: "partial", tone: "neutral" })
  })
})

describe("error code explanations", () => {
  it("explains the connector codes in plain words", () => {
    expect(explainErrorCode("auth_failed")).toBe("Credentials were rejected")
    expect(explainErrorCode("rate_limited")).toBe("Source asked us to slow down")
    for (const c of ["upstream_error", "not_found", "invalid_response", "aborted", "invalid_config", "connector_disabled", "credentials_unreadable"]) {
      expect(explainErrorCode(c), c).not.toMatch(/^Error code/)
    }
  })

  it("names an unknown code and returns null for none", () => {
    expect(explainErrorCode("weird_thing")).toBe("Error code weird_thing")
    expect(explainErrorCode(null)).toBeNull()
  })
})

describe("duration", () => {
  const t = "2026-01-01T00:00:00.000Z"
  it("formats", () => {
    expect(formatDuration(t, null)).toBe("still running")
    expect(formatDuration(t, "2026-01-01T00:00:00.300Z")).toBe("<1 s")
    expect(formatDuration(t, "2026-01-01T00:00:45.000Z")).toBe("45 s")
    expect(formatDuration(t, "2026-01-01T00:02:05.000Z")).toBe("2 min 5 s")
    expect(formatDuration(t, "2026-01-01T01:05:00.000Z")).toBe("1 h 5 min")
    expect(formatDuration(t, "2025-12-31T00:00:00.000Z")).toBe("unknown")
  })
})
