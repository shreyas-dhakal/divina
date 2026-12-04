import { validatePromiseRecord } from "@getdivina/spec";
import { describe, expect, it } from "vitest";
import { AnthropicModelClient } from "../src/anthropic.js";
import { extractCandidates, RestrictedDocumentError, toPromiseRecord } from "../src/extract.js";
import { RecordedModelClient } from "../src/recorded.js";
import { cand, doc } from "./helpers.js";

const run = (d = doc(), reply: unknown, allowRestricted = false) =>
  extractCandidates(d, new RecordedModelClient({ [d.id]: reply }, allowRestricted));

describe("quote guard", () => {
  it("accepts a verbatim quote and records exact offsets", async () => {
    const d = doc();
    const r = await run(d, { candidates: [cand()], unconverted: [] });
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    expect(d.text.slice(c.quoteLocation.start, c.quoteLocation.end)).toBe(c.quote);
    expect(c.quoteLocation.locator).toContain("§4.2");
    expect(c.status).toBe("proposed");
    expect(c.source).toBe("Acme Terms §4.2 Annual plans may be refunded within 30 days of purchase.");
  });

  it("rejects a quote that is not verbatim (paraphrase, ellipsis, case change) and reports it", async () => {
    const bad = [
      "Annual plans can be refunded within 30 days of purchase.",
      "Annual plans may be refunded ... of purchase.",
      "annual plans may be refunded within 30 days of purchase.",
      "Annual plans may be refunded within 30 days of purchase. Also lifetime support.",
    ];
    const r = await run(doc(), { candidates: bad.map((quote) => cand({ quote })), unconverted: [] });
    expect(r.candidates).toHaveLength(0);
    expect(r.rejected.map((x) => x.reason)).toEqual(bad.map(() => "quote-not-in-source"));
  });

  it("rejects trivially short quotes and malformed candidates", async () => {
    const r = await run(doc(), { candidates: [cand({ quote: "30 days" }), { nonsense: true }, cand({ confidence: "high" })], unconverted: [] });
    expect(r.candidates).toHaveLength(0);
    expect(r.rejected.map((x) => x.reason)).toEqual(["quote-too-short", "invalid-shape", "invalid-shape"]);
  });

  it("drops unconverted entries whose quote is not in the source", async () => {
    const r = await run(doc(), {
      candidates: [],
      unconverted: [
        { quote: "Monthly plans are not refundable.", reason: "x" },
        { quote: "We promise the moon at all times.", reason: "x" },
      ],
    });
    expect(r.unconverted.map((u) => u.quote)).toEqual(["Monthly plans are not refundable."]);
    expect(r.rejected).toHaveLength(1);
  });

  it("dedupes the same clause reported twice", async () => {
    const r = await run(doc(), { candidates: [cand(), cand({ promise: "again" })], unconverted: [] });
    expect(r.candidates).toHaveLength(1);
  });
});

describe("severity guard", () => {
  it.each(["policy", "support", "call", "other"] as const)("never block for kind %s", async (kind) => {
    const r = await run(doc({ kind }), { candidates: [cand({ severity: "block" })], unconverted: [] });
    expect(r.candidates[0]!.severity).toBe("review");
    expect(r.candidates[0]!.adjustments?.[0]).toContain("cannot yield block");
  });

  it.each(["terms", "contract", "compliance"] as const)("allows block for kind %s with a measurable value", async (kind) => {
    const r = await run(doc({ kind }), { candidates: [cand({ severity: "block" })], unconverted: [] });
    expect(r.candidates[0]!.severity).toBe("block");
  });

  it("downgrades block with no measurable value, and leaves review/info alone", async () => {
    const r = await run(doc(), {
      candidates: [cand({ severity: "block", value: [] }), cand({ quote: "Monthly plans are not refundable.", severity: "info", value: [] })],
      unconverted: [],
    });
    expect(r.candidates.map((c) => c.severity)).toEqual(["review", "info"]);
  });
});

describe("no enforce, no anchors, validates once confirmed", () => {
  it("strips enforce/anchors/unknown fields from model output", async () => {
    const r = await run(doc(), { candidates: [cand({ enforce: true, anchors: { files: ["**"], confirmed: true }, status: "active", id: "hijack" })], unconverted: [], extra: 1 });
    const c = r.candidates[0]! as unknown as Record<string, unknown>;
    expect("enforce" in c).toBe(false);
    expect("anchors" in c).toBe(false);
    expect(c.status).toBe("proposed");
    expect(c.id).not.toBe("hijack");
    expect(r.droppedFields).toBe(4);
  });

  it("confirmed candidates validate with validatePromiseRecord and carry no anchors", async () => {
    const r = await run(doc(), { candidates: [cand(), cand({ quote: "Monthly plans are not refundable.", severity: "review", value: [] })], unconverted: [] });
    for (const c of r.candidates) {
      const rec = toPromiseRecord(c, { owner: "legal" });
      expect(() => validatePromiseRecord(rec)).not.toThrow();
      expect(rec.anchors).toBeUndefined();
      expect(rec.enforce).toBeUndefined();
    }
    expect(toPromiseRecord(r.candidates[0]!).value).toEqual({ refund_window_days: 30 });
    expect(toPromiseRecord(r.candidates[0]!).scope).toEqual({ plan: "annual" });
  });

  it("only a human confirmation can set enforce", () => {
    return run(doc(), { candidates: [cand()], unconverted: [] }).then((r) => {
      expect(toPromiseRecord(r.candidates[0]!, { enforce: true }).enforce).toBe(true);
    });
  });

  it("generates unique, format-valid ids", async () => {
    const r = await run(doc(), {
      candidates: [cand(), cand({ quote: "Monthly plans are not refundable.", promise: "Annual plans refundable within 30 days" })],
      unconverted: [],
    });
    const ids = r.candidates.map((c) => c.id);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9][a-z0-9_.-]*$/);
  });

  it("clamps confidence to [0,1]", async () => {
    const r = await run(doc(), { candidates: [cand({ confidence: 7 })], unconverted: [] });
    expect(r.candidates[0]!.confidence).toBe(1);
  });
});

describe("restricted documents", () => {
  const restricted = doc({ sensitivity: "restricted" });
  it("is never sent to a client without allowRestricted", async () => {
    const client = new RecordedModelClient({ d1: { candidates: [], unconverted: [] } });
    await expect(extractCandidates(restricted, client)).rejects.toBeInstanceOf(RestrictedDocumentError);
    expect(client.calls).toHaveLength(0);
  });

  it("is sent to a client flagged allowRestricted", async () => {
    const client = new RecordedModelClient({ d1: { candidates: [cand()], unconverted: [] } }, true);
    const r = await extractCandidates(restricted, client);
    expect(client.calls.length).toBeGreaterThan(0);
    expect(r.candidates).toHaveLength(1);
  });

  it("the Anthropic client defaults to allowRestricted=false", () => {
    expect(new AnthropicModelClient({ apiKey: "x" }).allowRestricted).toBe(false);
  });
});
