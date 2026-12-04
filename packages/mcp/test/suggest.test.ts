import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalStore } from "@getdivina/core";
import { parseLiteralAnchor } from "@getdivina/spec";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer } from "../dist/index.js";
import { scanAnchors } from "../dist/suggest.js";

const markdown = "# Promises\n\n## annual-refund\n- promise: Annual plans have a 30-day refund window.\n" +
  "- value: refund_window_days = 30\n- source: Terms\n- severity: review\n";
let scratch: string;
let root: string;
let client: Client;
let server: ReturnType<typeof createServer>;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "divina-mcp-suggest-"));
  root = join(scratch, "repo");
  await mkdir(join(root, "src/billing"), { recursive: true });
  await writeFile(join(root, "PROMISES.md"), markdown);
  await writeFile(join(root, "src/billing/policy.ts"), "\nexport const refundWindowDays = 30;\n");
  server = createServer(createLocalStore(join(root, "PROMISES.md")));
  client = new Client({ name: "divina-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await client.close();
  await server.close();
  await rm(scratch, { recursive: true, force: true });
});

it("returns ranked evidence and the existing schema without editing the repository", async () => {
  await writeFile(join(root, ".gitignore"), "ignored.ts\n");
  await writeFile(join(root, "ignored.ts"), "const refund_window_days = 30;");
  await writeFile(join(root, "oversized.ts"), "const refund_window_days = 30;" + " ".repeat(256 * 1024));
  await writeFile(join(scratch, "outside.ts"), "const refund_window_days = 30;");
  await symlink(join(scratch, "outside.ts"), join(root, "outside.ts"));
  const result = await client.callTool({ name: "suggest_anchors", arguments: { id: "annual-refund", root } });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({
    promise: { id: "annual-refund" },
    guidance: expect.stringMatching(/human.*confirm/i),
    anchorsSchema: { type: "object", additionalProperties: false, properties: {
      files: expect.objectContaining({ type: "array", items: { type: "string" } }),
      symbols: expect.objectContaining({ type: "array", items: { type: "string" } }),
      keys: expect.objectContaining({ type: "array", items: { type: "string" } }),
      literals: expect.objectContaining({ type: "array", items: { type: "string" } }),
      ignore: expect.objectContaining({ type: "array", items: { type: "string" } }),
      confirmed: expect.objectContaining({ type: "boolean" }),
    } },
    suggestion: {
      files: ["src/billing/policy.ts"], symbols: ["refundWindowDays"], keys: [], ignore: [],
      literals: ["30 near refund|window in src/billing/**"],
      evidence: expect.arrayContaining([{ anchor: "refundWindowDays", path: "src/billing/policy.ts", line: 2,
        why: "Value key refundWindowDays and value 30 on the same line" }]),
      warnings: [],
    },
    truncated: false,
  });
  expect(result.structuredContent).not.toHaveProperty("anchorsSchema.required");
  const { literals } = result.structuredContent!.suggestion as { literals: string[] };
  expect(literals.map((literal) => parseLiteralAnchor(literal).in)).toEqual(["src/billing/**"]);
  expect(await readFile(join(root, "PROMISES.md"), "utf8")).toBe(markdown);
});

it("reports a timeout instead of returning a clean empty scan", async () => {
  const promise = (await createLocalStore(join(root, "PROMISES.md")).get("annual-refund"))!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const scan = scanAnchors(root, promise);
    vi.advanceTimersByTime(3_000);
    expect(await scan).toMatchObject({
      truncated: true,
      suggestion: { evidence: [], warnings: [expect.stringMatching(/truncated.*time limit/i)] },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("uses DIVINA_ROOT and reports a scan that reaches its byte budget", async () => {
  vi.stubEnv("DIVINA_ROOT", root);
  const data = " ".repeat(256 * 1024);
  await Promise.all(Array.from({ length: 17 }, (_, i) => writeFile(join(root, `z-${i}.ts`), data)));
  const result = await client.callTool({ name: "suggest_anchors", arguments: { id: "annual-refund" } });
  expect(result.structuredContent).toMatchObject({
    truncated: true,
    suggestion: { files: ["src/billing/policy.ts"], warnings: [expect.stringMatching(/truncated.*byte/i)] },
  });
});
