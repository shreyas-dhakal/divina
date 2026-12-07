import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { CONNECTOR_HELP, FALLBACK_HELP, helpFor } from "../lib/connector-help"

const dir = join(__dirname, "../../server/src/connectors")

/** The ids the server registers, read from each connector's source (the web app cannot import the server). */
function registeredIds(): string[] {
  const registry = readFileSync(join(dir, "registry.ts"), "utf8")
  const imports = [...registry.matchAll(/from "\.\/([a-z0-9-]+)\/index\.js"/g)].map((m) => m[1]!)
  return imports.map((d) => {
    const src = readFileSync(join(dir, d, "index.ts"), "utf8")
    const m = /^\s*id: "([a-z0-9-]+)",$/m.exec(src)
    if (!m) throw new Error(`cannot find the id of connector ${d}`)
    return m[1]!
  })
}

describe("connector help map", () => {
  it("finds the server's connectors", () => {
    expect(existsSync(dir)).toBe(true)
    expect(registeredIds().length).toBeGreaterThanOrEqual(10)
  })

  it("has an entry for every registered connector id (add help when you add a connector)", () => {
    const missing = registeredIds().filter((id) => !(id in CONNECTOR_HELP))
    expect(missing, `connectors without help in lib/connector-help.ts: ${missing.join(", ")}`).toEqual([])
  })

  it("has no entry for a connector that does not exist", () => {
    const ids = new Set(registeredIds())
    expect(Object.keys(CONNECTOR_HELP).filter((id) => !ids.has(id))).toEqual([])
  })

  it("has complete, JSON-serialisable entries", () => {
    for (const [id, h] of Object.entries(CONNECTOR_HELP)) {
      expect(h.summary, id).not.toBe("")
      expect(h.token.label, id).not.toBe("")
      expect(h.configNotes.length, id).toBeGreaterThan(0)
      expect(JSON.parse(JSON.stringify(h.configExample)), id).toEqual(h.configExample)
      expect(Object.keys(h.configExample).length, id).toBeGreaterThan(0)
    }
  })

  it("asks for an email where Basic auth needs one", () => {
    for (const id of ["confluence", "zendesk"]) {
      expect(CONNECTOR_HELP[id]!.extra.map((x) => x.key)).toEqual(["email"])
    }
    expect(CONNECTOR_HELP.stripe!.extra).toEqual([])
  })

  it("falls back for an unknown type instead of failing", () => {
    expect(helpFor("brand-new", "tickets")).toMatchObject({ ...FALLBACK_HELP, kind: "tickets" })
  })

  it("lists every connector directory (a new one must be registered)", () => {
    const dirs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    const registered = new Set(readFileSync(join(dir, "registry.ts"), "utf8").match(/\.\/([a-z0-9-]+)\/index\.js/g)?.map((s) => s.split("/")[1]))
    expect(dirs.filter((d) => !registered.has(d))).toEqual([])
  })
})
