import type { Detect, ParseUnifiedDiff, PromiseStore, PromisesForFiles } from "@divina/core";
import type { PromiseRecord } from "@divina/spec";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/index.js";

const core = vi.hoisted(() => ({
  detect: vi.fn<Detect>(),
  parseUnifiedDiff: vi.fn<ParseUnifiedDiff>(),
  promisesForFiles: vi.fn<PromisesForFiles>(),
}));
vi.mock("@divina/core", () => core);

const refund: PromiseRecord = {
  id: "annual-refunds",
  promise: "Annual plans can be refunded within 30 days.",
  severity: "block",
  source: "Terms §4.2",
  owner: "legal",
  scope: { plan: "annual" },
  value: { refundDays: 30 },
  anchors: {
    files: ["src/billing/**"],
    symbols: ["canRefund"],
    keys: ["refundDays"],
    literals: ["30"],
    confirmed: true,
  },
  enforce: true,
};
const retention: PromiseRecord = {
  id: "data-retention",
  promise: "Delete inactive accounts after 90 days.",
  severity: "review",
  source: "Retention policy",
};
const promises = [refund, retention];
const refundSummary = {
  id: refund.id,
  promise: refund.promise,
  severity: refund.severity,
  source: refund.source,
  owner: refund.owner,
};

describe("Divina MCP tools", () => {
  const store = {
    list: vi.fn<PromiseStore["list"]>(),
    get: vi.fn<PromiseStore["get"]>(),
  };
  let client: Client;
  let server: ReturnType<typeof createServer>;

  beforeEach(async () => {
    vi.resetAllMocks();
    store.list.mockResolvedValue(promises);
    store.get.mockImplementation(async (id) => promises.find((promise) => promise.id === id));
    client = new Client({ name: "divina-test", version: "1.0.0" });
    server = createServer(store);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server?.close();
  });

  it("advertises all five tools and describes when to call each", async () => {
    const { tools } = await client.listTools();
    expect(tools.map(({ name, description }) => [name, description])).toEqual([
      ["list_promises", expect.stringMatching(/when/i)],
      ["explain_promise", expect.stringMatching(/when/i)],
      ["promises_for_files", expect.stringMatching(/before/i)],
      ["promises_for_diff", expect.stringMatching(/after/i)],
      ["suggest_anchors", expect.stringMatching(/when/i)],
    ]);
  });

  it("lists all promise summaries as structured output and JSON text", async () => {
    const result = await client.callTool({ name: "list_promises" });
    const expected = { promises: [refundSummary, retention] };
    expect(result.structuredContent).toEqual(expected);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected, null, 2) }]);
  });

  it("explains the full promise record", async () => {
    const result = await client.callTool({ name: "explain_promise", arguments: { id: refund.id } });
    expect(result.structuredContent).toEqual({ promise: refund });
    expect(store.get).toHaveBeenCalledWith(refund.id);
  });

  it("looks up relevant files and includes match reasons", async () => {
    const path = "src/billing/refund.ts";
    const reasons = [{ kind: "file", anchor: "src/billing/**", path }] as const;
    core.promisesForFiles.mockReturnValue([{ promiseId: refund.id, reasons: [...reasons] }]);

    const result = await client.callTool({ name: "promises_for_files", arguments: { paths: [path] } });

    expect(core.promisesForFiles).toHaveBeenCalledWith(promises, [path]);
    expect(result.structuredContent).toEqual({ promises: [{ ...refundSummary, reasons }] });
  });

  it("parses the diff and returns matched promises with context and reasons", async () => {
    const path = "src/billing/refund.ts";
    const patch = [
      "diff --git a/src/billing/refund.ts b/src/billing/refund.ts",
      "--- a/src/billing/refund.ts",
      "+++ b/src/billing/refund.ts",
      "@@ -1 +1 @@",
      "-const refundDays = 30;",
      "+const refundDays = 14;",
    ].join("\n");
    const diff = { files: [{ path, added: ["const refundDays = 14;"], removed: ["const refundDays = 30;"] }] };
    const reasons = [{ kind: "literal", anchor: "30", path, line: "const refundDays = 30;" }] as const;
    core.parseUnifiedDiff.mockReturnValue(diff);
    core.detect.mockReturnValue([{ promiseId: refund.id, reasons: [...reasons] }]);

    const result = await client.callTool({ name: "promises_for_diff", arguments: { diff: patch } });

    expect(core.parseUnifiedDiff).toHaveBeenCalledWith(patch);
    expect(core.detect).toHaveBeenCalledWith(promises, diff);
    expect(result.structuredContent).toEqual({ promises: [{ ...refundSummary, reasons }] });
  });

  it("returns a successful empty result for a diff with no matches", async () => {
    core.parseUnifiedDiff.mockReturnValue({ files: [] });
    core.detect.mockReturnValue([]);
    const result = await client.callTool({ name: "promises_for_diff", arguments: { diff: "" } });
    expect(result.structuredContent).toEqual({ promises: [] });
    expect(result.isError).not.toBe(true);
  });

  it("returns anchor guidance and a schema for the agent to use", async () => {
    const result = await client.callTool({ name: "suggest_anchors", arguments: { id: refund.id } });

    expect(result.structuredContent).toEqual({
      promise: refund,
      guidance: expect.stringMatching(/human.*confirm/i),
      anchorsSchema: expect.objectContaining({
        type: "object",
        additionalProperties: false,
        properties: {
          files: expect.objectContaining({ type: "array", items: { type: "string" } }),
          symbols: expect.objectContaining({ type: "array", items: { type: "string" } }),
          keys: expect.objectContaining({ type: "array", items: { type: "string" } }),
          literals: expect.objectContaining({ type: "array", items: { type: "string" } }),
          ignore: expect.objectContaining({ type: "array", items: { type: "string" } }),
          confirmed: expect.objectContaining({ type: "boolean" }),
        },
      }),
    });
    expect(result.structuredContent).not.toHaveProperty("anchorsSchema.required");
    expect(store.get).toHaveBeenCalledWith(refund.id);
  });

  it.each(["explain_promise", "suggest_anchors"])("reports an unknown ID for %s", async (name) => {
    const result = await client.callTool({ name, arguments: { id: "missing-promise" } });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: expect.stringMatching(/unknown promise.*missing-promise/i) }]);
  });

  it.each([
    { name: "list_promises", arguments: { id: "unexpected" } },
    { name: "explain_promise", arguments: {} },
    { name: "suggest_anchors", arguments: { id: 42 } },
    { name: "promises_for_files", arguments: { paths: ["src/billing/refund.ts", 42] } },
    { name: "promises_for_diff", arguments: { diff: [] } },
  ])("rejects invalid input for $name", async (request) => {
    const result = await client.callTool(request);
    expect(result.isError).toBe(true);
    expect(store.get).not.toHaveBeenCalled();
    expect(store.list).not.toHaveBeenCalled();
    expect(core.parseUnifiedDiff).not.toHaveBeenCalled();
  });

  it("surfaces store failures as errors", async () => {
    store.list.mockRejectedValue(new Error("Promise store unavailable"));
    const result = await client.callTool({ name: "list_promises" });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "Promise store unavailable" }]);
  });

  it("surfaces diff parser failures as errors", async () => {
    core.parseUnifiedDiff.mockImplementation(() => {
      throw new Error("Invalid unified diff");
    });
    const result = await client.callTool({ name: "promises_for_diff", arguments: { diff: "invalid" } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "Invalid unified diff" }]);
    expect(core.detect).not.toHaveBeenCalled();
  });
});
