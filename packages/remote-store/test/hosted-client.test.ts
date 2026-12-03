import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostedClient, HostedError, resolveConfig } from "../src/index.js";

const base = "/v1/orgs/acme";
const project = base + "/projects/web";
const id = "abc12345-1234-1234-1234-abc123456789";
const hash = "a".repeat(64);
const now = "2026-01-01T00:00:00.000Z";
const token = "example-test-token";
const record = { id: "refund", promise: "Refunds apply.", source: "Terms", severity: "review" } as const;
const hostedRecord = { ...record, meta: { rev: 1, updatedAt: now, origin: "api", sources: [] } };
const markdown = "# Promises\n\n";
const report = {
  repo: "acme/web", via: "action", severity: "review", prRef: "acme/web#1",
  matches: [{ promiseId: "refund", reasons: [{ kind: "file", path: "src/refund.ts", anchor: "**/refund.ts" }] }],
} as const;
const finding = {
  ...report, id, ref: null, headSha: null, verdict: null, reportedBy: "token:" + id,
  matches: report.matches.map((match) => ({ ...match, promiseRev: 1 })), approvalState: [], createdAt: now,
};
const counts = { mode: "counts", promises: [{ id: "refund", accounts: { inScope: 2 }, conflicting: { count: 1 }, warnings: [] }] };
const decision = { promiseId: "refund", prUrl: "https://github.com/acme/web/pull/1", summary: "Review refund terms." };
const status = { id, state: "pending", routedRole: "admin", decision: null, deciderRole: null,
  decidedAt: null, exceptionExpiresAt: null, exceptionActive: false };
const detail = { ...status, project: "web", promiseId: "refund", promiseRevision: 1, prUrl: decision.prUrl,
  kind: "promise_change", summary: decision.summary, sourceCitation: "Terms", impactCounts: null,
  proposedChange: null, groupId: null, requiredDecisions: 1, expiresAt: now, requestedAt: now };
const route = { owner: null, groupId: null, requiredDecisions: 1, webhookUrl: null };
const csv = "id,plan\ncustomer,annual\n";
const event = { seq: "1", orgId: id, at: now, actorKind: "system", actorId: "system", action: "test",
  subjectKind: "promise", subjectId: id, data: {}, prevHash: null, hash, canonical: "{}" };
const page = <T>(...items: T[]) => ({ items, nextCursor: null });

describe("HostedClient over HTTP", () => {
  let client: HostedClient;
  let url: string;
  let server: ReturnType<typeof createServer>;
  let requests: { method?: string; path?: string; body: string; key?: string | string[]; match?: string; baseHash?: string | string[] }[];
  let responses: { status?: number; body?: unknown; text?: string; headers?: Record<string, string>; hang?: boolean; disconnect?: boolean }[];
  const approvalPath = base + "/approvals/" + id;
  const promisePath = project + "/promises/refund";
  const routingPath = project + "/approval-routing";

  beforeEach(async () => {
    requests = [];
    responses = [];
    server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = { method: req.method, path: req.url, body: Buffer.concat(chunks).toString(),
        key: req.headers["idempotency-key"], match: req.headers["if-match"], baseHash: req.headers["x-divina-base-hash"] };
      requests.push(request);
      if (req.headers.authorization !== "Bearer " + token) {
        res.writeHead(401).end();
        return;
      }
      const { status = 200, body, text, headers, hang, disconnect } = responses.shift() ?? { status: 400 };
      if (disconnect) {
        req.socket.destroy();
        return;
      }
      res.writeHead(status, { "content-type": "application/json", ...headers });
      if (hang) res.flushHeaders();
      else res.end(text ?? JSON.stringify(body));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    url = "http://127.0.0.1:" + address.port;
    const config = resolveConfig({ DIVINA_STORE: "remote", DIVINA_URL: url, DIVINA_ORG: "acme", DIVINA_PROJECT: "web", DIVINA_TOKEN: token });
    if (config.store !== "remote") throw new Error("Expected remote configuration");
    client = new HostedClient(config.remote);
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  it.each([
    ["listPromises", () => client.listPromises({ limit: 1, updatedSince: now }), "GET", project + "/promises?limit=1&updated_since=2026-01-01T00%3A00%3A00.000Z", page(hostedRecord)],
    ["getPromise", () => client.getPromise("refund"), "GET", promisePath, hostedRecord, undefined, { "x-divina-anchor-revision": "1" }, { ...hostedRecord, anchorRevision: 1 }],
    ["publishPromise", () => client.publishPromise(record), "POST", project + "/promises", hostedRecord, record],
    ["replacePromise", () => client.replacePromise(record), "PUT", promisePath, hostedRecord, record],
    ["reportFinding", () => client.reportFinding(report), "POST", project + "/findings", finding, report],
    ["listFindings", () => client.listFindings({ prRef: "acme/web#1" }), "GET", project + "/findings?pr_ref=acme%2Fweb%231", page(finding)],
    ["getFinding", () => client.getFinding(id), "GET", project + "/findings/" + id, finding],
    ["getImpact", () => client.getImpact(["refund"]), "GET", project + "/impact?promises=refund", counts],
    ["getOrgImpact", () => client.getOrgImpact(["refund"]), "GET", base + "/impact?promises=refund", counts],
    ["previewOrgImpact", () => client.previewOrgImpact({ promiseIds: ["refund"], proposed: { refund: { days: 14 } } }), "POST", base + "/impact", counts, { promiseIds: ["refund"], proposed: { refund: { days: 14 } } }],
    ["syncImport", () => client.syncImport(markdown, hash), "POST", project + "/sync/import", { baseHash: hash, stale: false, status: "unchanged", changedOnServer: [], items: [] }, markdown],
    ["putAnchors", () => client.putAnchors("refund", { files: ["src/**"] }, 1), "PUT", promisePath + "/anchors", { id: "refund", revision: 2, anchors: { files: ["src/**"] } }, { anchors: { files: ["src/**"] } }],
    ["importAccounts", () => client.importAccounts(csv), "POST", base + "/accounts/import", { imported: 1 }, csv],
    ["requestDecision", () => client.requestDecision(decision), "POST", base + "/approvals", status, { project: "web", ...decision }],
    ["getDecisionStatus", () => client.getDecisionStatus(id), "GET", approvalPath, status],
    ["getDecisionDetail", () => client.getDecisionDetail(id), "GET", approvalPath, { ...detail, decisions: [] }],
    ["listDecisions", () => client.listDecisions({ status: "pending" }), "GET", base + "/approvals?status=pending", page(detail)],
    ["decide", () => client.decide(id, { decision: "reject", note: "Keep the terms." }), "POST", approvalPath + "/decision", status, { decision: "reject", note: "Keep the terms." }],
    ["withdrawDecision", () => client.withdrawDecision(id), "POST", approvalPath + "/withdraw", status, {}],
    ["listApprovalRouting", () => client.listApprovalRouting(), "GET", routingPath, { items: [route] }],
    ["putApprovalRouting", () => client.putApprovalRouting({ owner: null }), "PUT", routingPath, route, { owner: null }],
    ["deleteApprovalRouting", () => client.deleteApprovalRouting(null), "DELETE", routingPath, { owner: null }, { owner: null }],
    ["setApprovalWebhookSecret", () => client.setApprovalWebhookSecret("A".repeat(43)), "PUT", routingPath + "/webhook-secret", { configured: true }, { secret: "A".repeat(43) }],
    ["verifyAudit", () => client.verifyAudit(), "GET", base + "/audit/verify", { valid: true }],
  ] as const)("%s sends and decodes the documented shape", async (name, invoke, method, path, body, input?, headers?, output?) => {
    responses.push({ body, headers });
    expect(await invoke()).toEqual(output ?? body);
    const [request] = requests;
    expect(request).toMatchObject({ method, path });
    if (input !== undefined) expect(typeof input === "string" ? request?.body : JSON.parse(request!.body)).toEqual(input);
    if (method !== "GET" && name !== "previewOrgImpact") expect(request?.key).toMatch(/^[!-~]{1,128}$/);
    if (name === "putAnchors") expect(request?.match).toBe("\"1\"");
    if (name === "syncImport") expect(request?.baseHash).toBe(hash);
  });

  describe("getExceptions", () => {
    const active = { promiseId: "refund", active: true, approvalId: id, expiresAt: "2026-12-04T12:00:00.000Z", deciderRole: "approver" };
    const request = { prRef: "acme/web#12", promiseIds: ["refund", "retention"] };

    it("sends exact PR and ids and decodes active and inactive items in order", async () => {
      const body = { items: [active, { promiseId: "retention", active: false }] };
      responses.push({ body });
      expect(await client.getExceptions(request)).toEqual(body);
      expect(requests[0]).toMatchObject({ method: "GET", path: project + "/exceptions?prRef=acme%2Fweb%2312&promises=refund%2Cretention" });
    });

    it.each([
      ["a missing approval id", { items: [{ ...active, approvalId: undefined }, { promiseId: "retention", active: false }] }],
      ["a non-boolean active", { items: [{ ...active, active: "true" }, { promiseId: "retention", active: false }] }],
      ["an unknown role", { items: [{ ...active, deciderRole: "root" }, { promiseId: "retention", active: false }] }],
      ["a bad expiry", { items: [{ ...active, expiresAt: "tomorrow" }, { promiseId: "retention", active: false }] }],
      ["a reordered answer", { items: [{ promiseId: "retention", active: false }, active] }],
      ["an answer for another promise", { items: [{ ...active, promiseId: "other" }, { promiseId: "retention", active: false }] }],
      ["a short answer", { items: [active] }],
      ["no items", {}],
    ])("rejects %s", async (_name, body) => {
      responses.push({ body });
      await expect(client.getExceptions(request)).rejects.toThrow("incompatible response");
    });

    it("rejects malformed requests before any call and surfaces server errors", async () => {
      await expect(client.getExceptions({ prRef: "acme/web", promiseIds: ["refund"] })).rejects.toThrow();
      await expect(client.getExceptions({ prRef: "acme/web#1", promiseIds: [] })).rejects.toThrow();
      await expect(client.getExceptions({ prRef: "acme/web#1", promiseIds: ["a", "a"] })).rejects.toThrow();
      expect(requests).toHaveLength(0);
      responses.push({ status: 403, body: { code: "forbidden" } });
      await expect(client.getExceptions(request)).rejects.toMatchObject({ status: 403 });
    });
  });

  it("decodes repo_edit approvals (null prUrl) and keeps unknown future kinds as unknown", async () => {
    const repoEdit = { ...detail, kind: "repo_edit", prUrl: null };
    responses.push({ body: { ...repoEdit, decisions: [] } }, { body: { ...detail, kind: "something_new", decisions: [] } }, { body: status }, { body: page(repoEdit) });
    expect(await client.getDecisionDetail(id)).toMatchObject({ kind: "repo_edit", prUrl: null });
    expect(await client.getDecisionDetail(id)).toMatchObject({ kind: "unknown" });
    expect((await client.getDecisionStatus(id)).state).toBe(status.state);
    expect((await client.listDecisions({ kind: "all" })).items[0]?.kind).toBe("repo_edit");
    expect(requests[3]?.path).toBe(base + "/approvals?kind=all");
  });

  it("exports promises, NDJSON events, and CSV", async () => {
    responses.push(
      { text: markdown, headers: { "content-type": "text/markdown", "x-divina-base-hash": hash } },
      { text: JSON.stringify(event) + "\n", headers: { "content-type": "application/x-ndjson" } },
      { text: "orgId,seq,at,actorKind,actorId,action,subjectKind,subjectId,data,prevHash,hash,canonical\r\n", headers: { "content-type": "text/csv" } },
    );
    expect(await client.exportPromises()).toEqual({ markdown, baseHash: hash });
    expect(await client.exportAudit()).toEqual([event]);
    expect(await client.exportAuditCsv()).toMatch(/^orgId,seq,/);
    expect(requests.map(({ path }) => path)).toEqual([project + "/export", base + "/audit", base + "/audit?format=csv"]);
  });

  it("retries transient responses, preserving the key and bytes, and accepts a caller key", async () => {
    responses.push({ status: 503 }, { status: 429, headers: { "retry-after": "0" } }, { status: 201, body: finding });
    const options = { idempotencyKey: "check-123" };
    expect(await client.reportFinding(report, options)).toEqual(finding);
    expect(requests.map(({ key }) => key)).toEqual(Array(3).fill(options.idempotencyKey));
    expect(new Set(requests.map(({ body }) => body)).size).toBe(1);
    responses.push({ disconnect: true }, { body: finding }, { body: finding });
    await client.reportFinding(report);
    await client.reportFinding(report);
    expect(requests[3]?.key).toBe(requests[4]?.key);
    expect(requests[4]?.key).not.toBe(requests[5]?.key);
  });

  it("waits for Retry-After and avoids retrying revision writes without replay support", async () => {
    responses.push({ status: 429, headers: { "retry-after": "1" } }, { body: counts }, { status: 503 });
    const startedAt = performance.now();
    expect(await client.getImpact(["refund"])).toEqual(counts);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(1_000);
    await expect(client.replacePromise(record)).rejects.toMatchObject({ status: 503 });
    expect(requests).toHaveLength(3);
  });

  it("maps problems and redacts tokens without retrying client errors or long Retry-After", async () => {
    responses.push(
      { status: 409, body: { status: 409, code: "unknown_base_hash", detail: "Saw " + token }, headers: { "x-divina-base-hash": hash } },
      { status: 429, headers: { "retry-after": "60" } },
      { status: 503, headers: { "retry-after": new Date(Date.now() + 60_000).toUTCString() } },
    );
    const conflict = client.syncImport(markdown, hash);
    await expect(conflict).rejects.toBeInstanceOf(HostedError);
    await expect(conflict).rejects.toMatchObject({ status: 409, code: "unknown_base_hash", message: "Saw [redacted]", baseHash: hash });
    await expect(client.getImpact(["refund"])).rejects.toMatchObject({ status: 429, retryAfterMs: 60_000 });
    await expect(client.getImpact(["refund"])).rejects.toMatchObject({ status: 503, retryAfterMs: expect.any(Number) });
    expect(requests).toHaveLength(3);
  });

  it("decodes suppression thresholds for both impact count fields", async () => {
    const suppressed = { ...counts, promises: [{
      ...counts.promises[0], accounts: { inScope: "<5" }, conflicting: { count: "<5" },
    }] };
    responses.push({ body: suppressed });
    expect(await client.getImpact(["refund"])).toEqual(suppressed);
  });

  it("decodes approval snapshots with suppressed and exact counts", async () => {
    const approval = { ...detail, impactCounts: { inScope: 8, withContractTerms: "<5", withCommitments: "<5" } };
    responses.push({ body: page(approval) });
    expect(await client.listDecisions()).toEqual(page(approval));
  });

  it("rejects malformed bodies, format changes and redirects without replaying requests", async () => {
    responses.push(
      { body: { ...counts, promises: [{ ...counts.promises[0], accounts: { inScope: "2" } }] } },
      { body: counts, headers: { "x-divina-format": "1" } },
      { status: 307, headers: { location: project + "/impact" } },
    );
    await expect(client.getImpact(["refund"])).rejects.toMatchObject({ status: 200, code: "invalid_response" });
    await expect(client.getImpact(["refund"])).rejects.toMatchObject({ status: 200, code: "invalid_response" });
    await expect(client.getImpact(["refund"])).rejects.toMatchObject({ status: 307 });
    expect(requests).toHaveLength(3);
  });

  it("limits request data and projects away unexpected finding and impact fields", async () => {
    const oversized = { ...report, verdict: "é".repeat(1025) };
    await expect(client.reportFinding(oversized)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(client.syncImport(" ".repeat(65_537), hash)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(client.importAccounts("id,plan\n1,\"" + "é".repeat(257) + "\"")).rejects.toMatchObject({ code: "invalid_request" });
    await expect(client.reportFinding({ ...report, verdict: "diff --git a/src/refund.ts b/src/refund.ts" }))
      .rejects.toMatchObject({ code: "invalid_request" });
    await expect(client.requestDecision({ ...decision, summary: "x".repeat(2001) }))
      .rejects.toMatchObject({ code: "invalid_request" });
    expect(requests).toHaveLength(0);
    responses.push({ body: { ...finding, impact: { ...counts, records: ["personal data"] } } });
    const unsafe = { ...report, diff: "source", matches: report.matches.map((match) => ({
      ...match, reasons: match.reasons.map((reason) => ({ ...reason, excerpt: "source", line: "source", patch: "source" })),
    })) };
    expect(await client.reportFinding(unsafe)).toEqual({ ...finding, impact: counts });
    expect(JSON.parse(requests[0]!.body)).toEqual(report);
  });

  it("times out reading a response body and bounds attempts", async () => {
    client = new HostedClient({ url, token, org: "acme", project: "web", timeoutMs: 75 });
    responses.push({ hang: true }, { hang: true }, { hang: true });
    await expect(client.getImpact(["refund"])).rejects.toMatchObject({ status: 0, code: "timeout" });
    expect(requests).toHaveLength(3);
  });

  it("requires HTTPS outside loopback", () => {
    expect(() => new HostedClient({ url: "http://example.test", token, org: "acme", project: "web" })).toThrow(/HTTPS/);
  });
});
