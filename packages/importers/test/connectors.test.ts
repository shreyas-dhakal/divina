import { describe, expect, it } from "vitest";
import {
  extractCandidates,
  readAccountCommitments,
  readSupportTickets,
  RecordedModelClient,
  toPromiseRecord,
} from "../src/index.js";

describe("account commitment CSV", () => {
  it("keeps valid rows, reports bad rows, and deduplicates on the first valid account", () => {
    const batch = readAccountCommitments("\uFEFFid,plan,commitment,display_name,email\r\n"
      + "acct-1,team,,Casey,casey@example.invalid\r\n"
      + 'acct-1,team,"We will export usage, on request to example@example.invalid.",Casey,casey@example.invalid\r\n'
      + "acct-1,team,We will keep usage for a year.,Casey,casey@example.invalid\r\n"
      + "acct-2,team\r\n", "accounts-2026");

    expect(batch.issues).toEqual([
      { row: 2, code: "invalid-commitment" },
      { row: 4, code: "duplicate-id", firstRow: 3 },
      { row: 5, code: "wrong-column-count" },
    ]);
    expect(batch.documents).toHaveLength(1);
    expect(batch.documents[0]).toMatchObject({
      id: "accounts-2026:row:3", title: "accounts-2026 — Account CSV row 3", kind: "other", sensitivity: "restricted",
      text: "# Account CSV row 3\n\nPlan: team\n\nWe will export usage, on request to [redacted email].",
    });
    const serialized = JSON.stringify(batch);
    expect(serialized).not.toMatch(/Casey|acct-1|@example\.invalid/);
  });

  it("masks internationalised email addresses", () => {
    const batch = readAccountCommitments("id,plan,commitment\na,team,\"Contact josé@example.com or user@exämple.com for exports.\"\n", "accounts");
    expect(batch.documents[0]?.text).toBe("# Account CSV row 2\n\nPlan: team\n\nContact [redacted email] or [redacted email] for exports.");
  });

  it("rejects missing or duplicate headers,malformed quoting, and oversized files", () => {
    expect(() => readAccountCommitments("id,plan\na,b\n", "accounts")).toThrow(/commitment/);
    expect(() => readAccountCommitments("id,plan,commitment,id\n", "accounts")).toThrow(/unique/);
    expect(() => readAccountCommitments('id,plan,commitment\na,b,"unfinished', "accounts")).toThrow(/row 2/i);
    expect(() => readAccountCommitments("é".repeat(600_000), "accounts")).toThrow(/bytes/);
    expect(() => readAccountCommitments(`id,plan,commitment\n${"a,b,text\n".repeat(1001)}`, "accounts")).toThrow(/rows/);
    expect(() => readAccountCommitments(`${"column,".repeat(64)}last`, "accounts")).toThrow(/columns/);
    expect(readAccountCommitments(`id,plan,commitment\na,b,${"é".repeat(257)}`, "accounts").issues)
      .toEqual([{ row: 2, code: "invalid-commitment" }]);
  });
});

describe("support exports", () => {
  it("projects mapped JSON ticket data, dropping requesters and unrelated messages", () => {
    const batch = readSupportTickets(JSON.stringify({ tickets: [
      { id: 123, reply: { body: "We will respond within two hours." }, requester: { name: "Casey" }, description: "A private message" },
      { id: "123", reply: { body: "We will respond within a day." } },
      { id: "casey@example.invalid", reply: { body: "We will respond today." } },
      { id: 124, reply: { body: null } },
      null,
    ] }), "support-2026", { format: "json", recordsKey: "tickets", id: "id", message: "reply.body" });
    expect(batch.documents).toEqual([{
      id: "support-2026:ticket:123", title: "support-2026 — Ticket 123", kind: "support", sensitivity: "restricted",
      text: "# Ticket 123\n\nWe will respond within two hours.",
    }]);
    expect(batch.issues).toEqual([
      { row: 2, code: "duplicate-id", firstRow: 1 }, { row: 3, code: "invalid-id" },
      { row: 4, code: "invalid-commitment" }, { row: 5, code: "invalid-record" },
    ]);
  });

  it("supports mapped CSV headers, multiline replies, and physical row numbers", () => {
    const batch = readSupportTickets('Conversation ID,reply.body,email\n'
      + 'IC-1,"We will respond within two hours.\nSay ""help"" to reach us.",casey@example.invalid\n'
      + "IC-2,,casey@example.invalid\n", "intercom", { format: "csv", id: "Conversation ID", message: "reply.body" });
    expect(batch.documents[0]?.text).toBe('# Ticket IC-1\n\nWe will respond within two hours.\nSay "help" to reach us.');
    expect(batch.issues).toEqual([{ row: 4, code: "invalid-commitment" }]);
  });

  it("validates JSON structure and maps only own properties", () => {
    const config = { format: "json", id: "id", message: "reply.body" } as const;
    expect(() => readSupportTickets('{"tickets":[]}', "support", config)).toThrow(/array/);
    expect(() => readSupportTickets("{invalid", "support", config)).toThrow(/JSON/);
    expect(() => readSupportTickets("[{}]", "support", { ...config, message: "id" })).toThrow(/distinct/);
    const batch = readSupportTickets('[{"id":1,"reply":{}}]', "support", { ...config, message: "reply.constructor.name" });
    expect(batch.issues).toEqual([{ row: 1, code: "invalid-commitment" }]);
  });

  it("bounds JSON ticket count and message bytes", () => {
    const config = { format: "json", id: "id", message: "message" } as const;
    expect(() => readSupportTickets(JSON.stringify(Array.from({ length: 1001 }, () => ({}))), "support", config)).toThrow(/rows/);
    const batch = readSupportTickets(JSON.stringify([{ id: 1, message: "é".repeat(8193) }]), "support", config);
    expect(batch.documents).toEqual([]);
    expect(batch.issues).toEqual([{ row: 1, code: "invalid-commitment" }]);
  });
});

describe("connector review handoff", () => {
  it.each([
    readAccountCommitments("id,plan,commitment\na1,team,We will respond within two hours.", "accounts"),
    readSupportTickets('[{"id":"T-1","reply":"We will respond within two hours."}]', "support",
      { format: "json", id: "id", message: "reply" }),
  ])("uses source IDs, quote offsets, locators, and confirmation from the existing importer", async ({ documents }) => {
    const doc = documents[0]!;
    const quote = "We will respond within two hours.";
    const model = new RecordedModelClient({ [doc.id]: { candidates: [{
      promise: "Respond within two hours", quote, severity: "block", confidence: 0.9, rationale: "Explicit target",
      value: [{ key: "response_hours", value: "2" }],
    }], unconverted: [] } }, true);
    const result = await extractCandidates(doc, model);
    expect(result.documentId).toBe(doc.id);
    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0]!;
    expect(candidate).toMatchObject({ status: "proposed", severity: "review" });
    expect(candidate).not.toHaveProperty("enforce");
    expect(candidate).not.toHaveProperty("anchors");
    expect(doc.text.slice(candidate.quoteLocation.start, candidate.quoteLocation.end)).toBe(quote);
    expect(candidate.quoteLocation.locator).toBe(doc.text.split("\n")[0]?.slice(2));
    expect(toPromiseRecord(candidate)).toMatchObject({ source: expect.stringContaining(doc.title), value: { response_hours: 2 } });
  });
});
