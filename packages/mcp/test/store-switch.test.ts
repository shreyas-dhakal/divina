import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureToken, startFixture } from "../../remote-store/test/fixture-server.js";
import { createServer } from "../src/index.js";
import { openStore } from "../src/store.js";

const examples = join(dirname(fileURLToPath(import.meta.url)), "../../../examples/PROMISES.md");
const LOCAL_MD = `# Promises

## local-only
- promise: Local promise
- source: Test
- severity: review
`;

let dir: string;
let fixture: Awaited<ReturnType<typeof startFixture>>;
let client: Client;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "divina-mcp-"));
  await writeFile(join(dir, "PROMISES.md"), LOCAL_MD);
  await writeFile(join(dir, "divina.json"), JSON.stringify({ remote: { cacheDir: join(dir, "cache") } }));
  fixture = await startFixture(examples);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close();
  await fixture.close();
  await rm(dir, { recursive: true, force: true });
});

const remoteEnv = (): NodeJS.ProcessEnv => ({
  DIVINA_STORE: "remote", DIVINA_URL: fixture.url, DIVINA_ORG: "acme", DIVINA_PROJECT: "web-app",
  DIVINA_TOKEN: fixtureToken,
});

async function call(env: NodeJS.ProcessEnv, name: string, args: Record<string, unknown> = {}) {
  const { store, source } = openStore(env, dir);
  const server = createServer(store, { source });
  client = new Client({ name: "divina-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return client.callTool({ name, arguments: args });
}

describe("MCP store selection", () => {
  it("serves the local file by default and names it in source", async () => {
    const result = await call({}, "list_promises");
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      promises: [{ id: "local-only", promise: "Local promise", severity: "review", source: "Test" }],
      source: "local:PROMISES.md",
    });
    expect(fixture.requests).toEqual([]);
  });

  it("honours DIVINA_PROMISES", async () => {
    await writeFile(join(dir, "other.md"), LOCAL_MD.replace("local-only", "other-one"));
    const result = await call({ DIVINA_PROMISES: "other.md" }, "list_promises");
    expect(result.structuredContent).toMatchObject({ source: "local:other.md" });
    expect(JSON.stringify(result.structuredContent)).toContain("other-one");
  });

  it("stays local when only a token is set", async () => {
    const result = await call({ DIVINA_TOKEN: fixtureToken }, "list_promises");
    expect(result.structuredContent).toMatchObject({ source: "local:PROMISES.md" });
    expect(fixture.requests).toEqual([]);
  });

  it("serves the hosted project when selected, with no secret in the result", async () => {
    const result = await call(remoteEnv(), "list_promises");
    expect(result.structuredContent).toMatchObject({ source: "remote:acme/web-app" });
    expect(JSON.stringify(result)).toContain("refund-window-annual");
    expect(JSON.stringify(result)).not.toContain(fixtureToken);
    expect(JSON.stringify(result)).not.toContain(fixture.url);
    expect(fixture.requests[0]?.authorization).toBe(`Bearer ${fixtureToken}`);
  });

  it("says when it served an offline snapshot because the server is down", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeFile(join(dir, "PROMISES.md"), await readFile(examples, "utf8"));
    await fixture.close();
    const result = await call(remoteEnv(), "explain_promise", { id: "refund-window-annual" });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      source: "remote:acme/web-app (offline snapshot; server unreachable)",
    });
  });

  it("returns a tool error and never an empty list when unreachable with fail", async () => {
    await writeFile(join(dir, "divina.json"), JSON.stringify({ remote: { cacheDir: join(dir, "cache"), onUnavailable: "fail" } }));
    await fixture.close();
    const result = await call(remoteEnv(), "list_promises");
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/network request failed/);
    expect(JSON.stringify(result)).not.toContain(fixtureToken);
  });
});
