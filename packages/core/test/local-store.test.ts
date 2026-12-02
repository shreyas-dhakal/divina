import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalStore, createLocalStore } from "../src/index.js";

const fixture = new URL("./fixtures/promises.json", import.meta.url).pathname;
const tmp = (content: string) => {
  const f = join(mkdtempSync(join(tmpdir(), "divina-")), "p.json");
  writeFileSync(f, content);
  return f;
};
const rec = { id: "a", promise: "p", source: "s", severity: "info" };

describe("LocalStore", () => {
  it("loads the fixture", async () => {
    const s = createLocalStore(fixture);
    expect(s).toBeInstanceOf(LocalStore);
    const all = await s.list();
    expect(all.map((p) => p.id)).toEqual(["refund-30", "unanchored"]);
    expect((await s.get("refund-30"))?.enforce).toBe(true);
    expect(await s.get("missing")).toBeUndefined();
  });
  it("missing file", async () => {
    await expect(createLocalStore("/nonexistent/p.json").list()).rejects.toThrow(/Cannot read promises file/);
  });
  it("invalid JSON", async () => {
    await expect(createLocalStore(tmp("{nope")).list()).rejects.toThrow(/Invalid JSON/);
  });
  it("not an array", async () => {
    await expect(createLocalStore(tmp("{}")).list()).rejects.toThrow(/JSON array/);
  });
  it.each([
    [{ ...rec, id: "" }, /"id" must be a non-empty string/],
    [{ ...rec, promise: 3 }, /"promise"/],
    [{ ...rec, source: undefined }, /"source"/],
    [{ ...rec, severity: "high" }, /"severity" must be one of block, review, info/],
    [{ ...rec, enforce: "yes" }, /"enforce"/],
    [{ ...rec, owner: 1 }, /"owner"/],
    [{ ...rec, value: { a: [] } }, /"value"/],
    [{ ...rec, scope: { a: 1 } }, /"scope"/],
    [{ ...rec, anchors: [] }, /"anchors" must be an object/],
    [{ ...rec, anchors: { files: "src" } }, /"anchors.files" must be an array of strings/],
    [{ ...rec, anchors: { literals: [30] } }, /"anchors.literals"/],
    [{ ...rec, anchors: { confirmed: 1 } }, /"anchors.confirmed"/],
    ["str", /expected an object/],
  ])("rejects invalid record %#", async (bad, re) => {
    await expect(createLocalStore(tmp(JSON.stringify([bad]))).list()).rejects.toThrow(re);
  });
  it("error names the index and id", async () => {
    await expect(createLocalStore(tmp(JSON.stringify([rec, { ...rec, id: "b", severity: "x" }]))).list())
      .rejects.toThrow(/\[1\] \(id "b"\)/);
  });
  it("rejects duplicate ids", async () => {
    await expect(createLocalStore(tmp(JSON.stringify([rec, rec]))).list()).rejects.toThrow(/duplicate promise id "a"/);
  });
  it("defaults to .divina/promises.json", async () => {
    await expect(new LocalStore().list()).rejects.toThrow(/\.divina\/promises\.json/);
  });
});
