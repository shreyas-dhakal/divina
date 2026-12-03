import { describe, expect, it } from "vitest";
import { chunkDocument, locatorAt, splitSections } from "../src/chunker.js";

const TEXT = [
  "# Terms of Service",
  "Intro paragraph.",
  "",
  "## 4. Billing",
  "4.1 Renewals are automatic.",
  "",
  "4.2 Refunds within 30 days.",
  "",
  "## 7. Data",
  "7.1 Deleted within 30 days.",
  "",
].join("\n");

describe("chunker", () => {
  it("detects markdown headings and numbered clauses with numbers", () => {
    const secs = splitSections(TEXT);
    expect(secs.map((s) => s.locator)).toEqual(["Terms of Service", "§4 Billing", "§4.1 Renewals are automatic.", "§4.2 Refunds within 30 days.", "§7 Data", "§7.1 Deleted within 30 days."]);
  });

  it("covers the whole text contiguously with exact offsets", () => {
    const chunks = chunkDocument(TEXT, { maxChars: 60 });
    expect(chunks.length).toBeGreaterThan(1);
    let pos = 0;
    for (const c of chunks) {
      expect(c.start).toBe(pos);
      expect(c.text).toBe(TEXT.slice(c.start, c.end));
      pos = c.end;
    }
    expect(pos).toBe(TEXT.length);
  });

  it("does not split a clause that fits in a chunk", () => {
    for (const c of chunkDocument(TEXT, { maxChars: 60 })) {
      for (const clause of ["4.2 Refunds within 30 days.", "7.1 Deleted within 30 days."]) {
        const at = TEXT.indexOf(clause);
        if (c.start <= at && at < c.end) expect(c.end).toBeGreaterThanOrEqual(at + clause.length);
      }
    }
  });

  it("records locators per chunk and resolves a locator at an offset", () => {
    const chunks = chunkDocument(TEXT, { maxChars: 60 });
    const at = TEXT.indexOf("Refunds within");
    expect(chunks.find((c) => c.start <= at && at < c.end)!.locators).toContain("§4.2 Refunds within 30 days.");
    expect(locatorAt(TEXT, at)).toBe("§4.2 Refunds within 30 days.");
  });

  it("splits one oversized section at paragraph breaks and keeps offsets exact", () => {
    const big = "## 1. Big\n\n" + Array.from({ length: 30 }, (_, i) => `Paragraph ${i} sentence here.`).join("\n\n");
    const chunks = chunkDocument(big, { maxChars: 200 });
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.map((c) => c.text).join("")).toBe(big);
  });

  it("handles text with no structure and empty text", () => {
    expect(chunkDocument("just some words", {})).toHaveLength(1);
    expect(chunkDocument("")).toHaveLength(0);
  });
});
