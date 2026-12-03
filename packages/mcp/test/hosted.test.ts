import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatImpact } from "../src/hosted.js";
import { createServer as createMcp } from "../src/index.js";
import { openStore } from "../src/store.js";

const TOKEN = "dvn_secret_token_value";
const APPROVAL = "6f1c2b0e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const FINDING = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const PR = "https://github.com/acme/web/pull/12";
const LOCAL_MD = "# Promises\n\n## local-only\n- promise: Local promise\n- source: Test\n- severity: review\n";
const LOCAL_TOOLS = ["explain_promise", "list_promises", "promises_for_diff", "promises_for_files", "suggest_anchors"];
const API = "/v1/orgs/acme";

const statusBody = (over: Record<string, unknown> = {}) => ({
  id: APPROVAL, state: "pending", routedRole: "approver", decision: null, deciderRole: null, decidedAt: null,
  exceptionExpiresAt: null, exceptionActive: false, ...over,
});

interface Seen { method: string; path: string; body: string; auth?: string; key?: string }
let dir: string;
let http: Server;
let url: string;
let seen: Seen[];
let respond: (req: Seen) => { status: number; body: unknown } | "hang";
let client: Client | undefined;

async function readBody(req: IncomingMessage) {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "divina-mcp-hosted-"));
  await writeFile(join(dir, "PROMISES.md"), LOCAL_MD);
  seen = [];
  respond = () => ({ status: 404, body: { status: 404, code: "not_found" } });
  http = createServer(async (req, res) => {
    const entry: Seen = {
      method: req.method ?? "", path: req.url ?? "", body: await readBody(req),
      auth: req.headers.authorization, key: req.headers["idempotency-key"] as string | undefined,
    };
    seen.push(entry);
    const out = respond(entry);
    if (out === "hang") return req.socket.destroy();
    res.writeHead(out.status, { "Content-Type": out.status < 400 ? "application/json" : "application/problem+json", "X-Divina-Format": "0" });
    res.end(JSON.stringify(out.body));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await client?.close();
  await new Promise((resolve) => http.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

const remoteEnv = (): NodeJS.ProcessEnv => ({
  DIVINA_STORE: "remote", DIVINA_URL: url, DIVINA_ORG: "acme", DIVINA_PROJECT: "web-app", DIVINA_TOKEN: TOKEN,
});

async function connect(env: NodeJS.ProcessEnv) {
  const { store, source, hosted } = openStore(env, dir);
  const server = createMcp(store, { source, hosted });
  client = new Client({ name: "divina-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return client;
}
async function call(name: string, args: Record<string, unknown>) {
  const c = await connect(remoteEnv());
  return c.callTool({ name, arguments: args });
}
const text = (r: { content?: unknown }) => (r.content as { text: string }[])[0]!.text;

describe("hosted tool registration", () => {
  it("registers exactly the five local tools in local mode", async () => {
    const c = await connect({});
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual(LOCAL_TOOLS);
  });

  it("registers exactly the five local tools when only a token is set", async () => {
    const c = await connect({ DIVINA_TOKEN: TOKEN });
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual(LOCAL_TOOLS);
  });

  it("adds the four hosted tools in remote mode", async () => {
    const c = await connect(remoteEnv());
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual(
      [...LOCAL_TOOLS, "decision_status", "get_impact", "report_finding", "request_decision"].sort());
  });
});

describe("get_impact", () => {
  it("returns counts only, verbatim, with the bearer token sent to the server", async () => {
    respond = () => ({ status: 200, body: { mode: "counts", promises: [
      { id: "refund-window-annual", accounts: { inScope: 42 }, conflicting: { count: 7 }, warnings: ["stale import"] }] } });
    const r = await call("get_impact", { promiseIds: ["refund-window-annual"] });
    expect(r.isError).not.toBe(true);
    expect(r.structuredContent).toMatchObject({ mode: "counts", promises: [
      { id: "refund-window-annual", accountsInScope: 42, accountsConflicting: 7, warnings: ["stale import"] }] });
    expect(seen[0]).toMatchObject({ method: "GET", path: `${API}/projects/web-app/impact?promises=refund-window-annual`, auth: `Bearer ${TOKEN}` });
    expect(text(r)).not.toContain(TOKEN);
  });

  it("returns the link when the project is link-only", async () => {
    respond = () => ({ status: 200, body: { mode: "link-only", url: `${API}/impact?promises=refund-window-annual` } });
    const r = await call("get_impact", { promiseIds: ["refund-window-annual"] });
    expect(r.structuredContent).toMatchObject({ mode: "link-only", link: `${API}/impact?promises=refund-window-annual` });
  });

  it("shows suppressed counts verbatim and never turns them into numbers", () => {
    const out = formatImpact({ mode: "counts", promises: [
      { id: "p", accounts: { inScope: "<5" as unknown as number }, conflicting: { count: "<5" as unknown as number }, warnings: [] }] });
    expect(out).toMatchObject({ promises: [{ accountsInScope: "<5", accountsConflicting: "<5" }] });
    expect(JSON.stringify(out)).toContain('"<5"');
  });

  it("rejects malformed IDs before any request", async () => {
    const r = await call("get_impact", { promiseIds: ["Bad ID!"] });
    expect(r.isError).toBe(true);
    expect(seen).toEqual([]);
  });
});

describe("request_decision", () => {
  const args = { promiseId: "refund-window-annual", summary: "Cut annual refund window from 30 to 14 days.", requestedOutcome: "Approve the new 14 day window", prUrl: PR };

  it("creates an approval and tells the agent to stop", async () => {
    respond = () => ({ status: 202, body: statusBody() });
    const r = await call("request_decision", args);
    expect(r.isError).not.toBe(true);
    const out = r.structuredContent as { approvalId: string; state: string; next: string };
    expect(out).toMatchObject({ approvalId: APPROVAL, state: "pending" });
    expect(out.next).toMatch(/^STOP\./);
    expect(out.next).toMatch(/Do NOT edit or "fix" the promise/);
    const sent = JSON.parse(seen[0]!.body);
    expect(sent).toMatchObject({ project: "web-app", promiseId: "refund-window-annual", kind: "promise_change", prUrl: PR });
    expect(sent.summary).toContain("Requested outcome: Approve the new 14 day window");
    expect(seen[0]!.path).toBe(`${API}/approvals`);
    expect(seen[0]!.key).toMatch(/^mcp-[0-9a-f]{64}$/);
  });

  it("uses the same idempotency key for the same request", async () => {
    respond = () => ({ status: 202, body: statusBody() });
    const c = await connect(remoteEnv());
    await c.callTool({ name: "request_decision", arguments: args });
    await c.callTool({ name: "request_decision", arguments: args });
    expect(seen[0]!.key).toBe(seen[1]!.key);
  });

  it.each([
    ["a fenced code block", "Change it:\n```ts\nconst days = 14;\n```"],
    ["a diff header", "diff --git a/src/refund.ts b/src/refund.ts\n@@ -1 +1 @@"],
    ["a hunk", "intro\n@@ -1,3 +1,3 @@\n-30\n+14"],
  ])("refuses %s in the summary and sends nothing", async (_label, summary) => {
    const r = await call("request_decision", { ...args, summary });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/diff or code block/);
    expect(seen).toEqual([]);
  });

  it("refuses code in requestedOutcome", async () => {
    const r = await call("request_decision", { ...args, requestedOutcome: "```\nx\n```" });
    expect(r.isError).toBe(true);
    expect(seen).toEqual([]);
  });

  it("caps free text client-side", async () => {
    const r = await call("request_decision", { ...args, summary: "a".repeat(1201) });
    expect(r.isError).toBe(true);
    expect(seen).toEqual([]);
  });
});

describe("decision_status", () => {
  it("returns state, decider role and time without any notes or people", async () => {
    respond = () => ({ status: 200, body: statusBody({ state: "approved", decision: "approve", deciderRole: "admin", decidedAt: "2026-12-01T10:00:00.000Z" }) });
    const r = await call("decision_status", { approvalId: APPROVAL });
    expect(r.structuredContent).toMatchObject({ approvalId: APPROVAL, state: "approved", deciderRole: "admin", decidedAt: "2026-12-01T10:00:00.000Z" });
    expect(seen[0]).toMatchObject({ method: "GET", path: `${API}/approvals/${APPROVAL}` });
    expect(Object.keys(r.structuredContent as object).sort()).toEqual(
      ["approvalId", "decidedAt", "decision", "deciderRole", "exceptionActive", "exceptionExpiresAt", "next", "state", "source"].sort());
  });

  it("says to keep waiting while pending", async () => {
    respond = () => ({ status: 200, body: statusBody() });
    const r = await call("decision_status", { approvalId: APPROVAL });
    expect((r.structuredContent as { next: string }).next).toMatch(/Still waiting/);
  });

  it("rejects non-UUID IDs", async () => {
    expect((await call("decision_status", { approvalId: "nope" })).isError).toBe(true);
    expect(seen).toEqual([]);
  });
});

describe("report_finding", () => {
  const args = { repo: "acme/web", prRef: "acme/web#12", severity: "review", verdict: "Refund window changes.",
    matches: [{ promiseId: "refund-window-annual", reasons: [{ kind: "file", path: "src/refund.ts", anchor: "src/refund.ts" }] }] };

  it("sends metadata only, as an agent finding", async () => {
    respond = () => ({ status: 201, body: { id: FINDING, repo: "acme/web", prRef: "acme/web#12", headSha: null, ref: null, via: "agent",
      severity: "review", verdict: "Refund window changes.", reportedBy: "token", createdAt: "2026-12-01T10:00:00.000Z",
      matches: [{ promiseId: "refund-window-annual", promiseRev: 1, reasons: [] }], approvalState: [] } });
    const r = await call("report_finding", args);
    expect(r.structuredContent).toMatchObject({ findingId: FINDING, promises: ["refund-window-annual"] });
    const sent = JSON.parse(seen[0]!.body);
    expect(sent.via).toBe("agent");
    expect(JSON.stringify(sent)).not.toContain("excerpt");
  });

  it("rejects excerpts and code-like verdicts", async () => {
    const withExcerpt = { ...args, matches: [{ promiseId: "refund-window-annual", reasons: [{ kind: "file", path: "a", anchor: "a", excerpt: "const x = 1" }] }] };
    expect((await call("report_finding", withExcerpt)).isError).toBe(true);
    expect((await call("report_finding", { ...args, verdict: "```x```" })).isError).toBe(true);
    expect(seen).toEqual([]);
  });
});

describe("error mapping", () => {
  const cases: [number, RegExp][] = [
    [401, /rejected the token/], [403, /impact:read scope/], [404, /Not found/], [429, /Rate limited/], [400, /rejected the request as invalid/], [409, /Conflicting/],
  ];
  it.each(cases)("maps HTTP %i to a short tool error without the server body or token", async (status, pattern) => {
    respond = () => ({ status, body: { status, code: "some_code", detail: `leaked detail ${TOKEN} acme-customer@example.com` } });
    const r = await call("get_impact", { promiseIds: ["p"] });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(pattern);
    expect(text(r)).not.toContain(TOKEN);
    expect(text(r)).not.toContain("leaked detail");
    expect(text(r)).not.toContain("acme-customer");
  });

  it("maps 500 to a server error", async () => {
    respond = () => ({ status: 500, body: { status: 500, code: "boom", detail: "stack trace" } });
    const r = await call("decision_status", { approvalId: APPROVAL });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/server error \(500\)/);
    expect(text(r)).not.toContain("stack trace");
  });

  it("returns a clear unreachable result instead of crashing", async () => {
    const c = await connect({ ...remoteEnv(), DIVINA_URL: "http://127.0.0.1:1" });
    const r = await c.callTool({ name: "get_impact", arguments: { promiseIds: ["p"] } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/unreachable/);
    expect(text(r)).not.toContain(TOKEN);
    expect((await c.listTools()).tools.length).toBe(9);
  }, 20_000);

  it("reports an unreadable response without leaking it", async () => {
    respond = () => ({ status: 200, body: { surprise: TOKEN } });
    const r = await call("get_impact", { promiseIds: ["p"] });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/cannot read/);
    expect(text(r)).not.toContain(TOKEN);
  });
});
