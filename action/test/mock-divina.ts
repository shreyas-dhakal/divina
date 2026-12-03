import { createServer, type IncomingMessage } from "node:http";

export const TOKEN = "dvn_mocktoken";
export const FINDING_ID = "11111111-1111-4111-8111-111111111111";
export const APPROVAL_ID = "22222222-2222-4222-8222-222222222222";
const BASE = "/v1/orgs/acme/projects/web-app";

export interface Recorded { method: string; path: string; body: string; idempotencyKey?: string; authorization?: string }

export interface MockState {
  findingStatus: number;
  impactStatus: number;
  /** Raw JSON body for GET impact. */
  impact: unknown;
  findings: unknown[];
  approvalStatus: number;
  approval: unknown;
  exportMarkdown: string;
  exceptionsStatus: number;
  /** Raw JSON for GET exceptions, or a function of the requested ids. Default: no exception for any id. */
  exceptions: unknown | ((ids: string[], prRef: string) => unknown);
}

/** A local stand-in for the Divina server. Plain HTTP on loopback, which the typed client allows. */
export async function startMockDivina() {
  const requests: Recorded[] = [];
  const state: MockState = {
    findingStatus: 201,
    impactStatus: 200,
    impact: { mode: "counts", promises: [] },
    findings: [],
    approvalStatus: 200,
    approval: {
      id: APPROVAL_ID, state: "pending", routedRole: "admin", decision: null, deciderRole: null,
      decidedAt: null, exceptionExpiresAt: null, exceptionActive: false,
    },
    exportMarkdown: "# Promises\n",
    exceptionsStatus: 200,
    exceptions: (ids: string[]) => ({ items: ids.map((promiseId) => ({ promiseId, active: false })) }),
  };
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push({
      method: req.method ?? "GET", path: url.pathname + url.search, body: Buffer.concat(chunks).toString("utf8"),
      idempotencyKey: req.headers["idempotency-key"] as string | undefined, authorization: req.headers.authorization,
    });
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    const problem = (status: number) => {
      res.writeHead(status, { "Content-Type": "application/problem+json" });
      res.end(JSON.stringify({ status, code: "forbidden" }));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return problem(401);
    if (req.method === "POST" && url.pathname === `${BASE}/findings`) {
      if (state.findingStatus !== 201) return problem(state.findingStatus);
      return send(201, finding({ matches: [] }));
    }
    if (req.method === "GET" && url.pathname === `${BASE}/findings`) return send(200, { items: state.findings, nextCursor: null });
    if (req.method === "GET" && url.pathname === `${BASE}/impact`) {
      if (state.impactStatus !== 200) return problem(state.impactStatus);
      return send(200, state.impact);
    }
    if (req.method === "GET" && url.pathname === `/v1/orgs/acme/approvals/${APPROVAL_ID}`) {
      if (state.approvalStatus !== 200) return problem(state.approvalStatus);
      return send(200, state.approval);
    }
    if (req.method === "GET" && url.pathname === `${BASE}/exceptions`) {
      if (state.exceptionsStatus !== 200) return problem(state.exceptionsStatus);
      const ids = (url.searchParams.get("promises") ?? "").split(",");
      return send(200, typeof state.exceptions === "function"
        ? (state.exceptions as (ids: string[], prRef: string) => unknown)(ids, url.searchParams.get("prRef") ?? "")
        : state.exceptions);
    }
    if (req.method === "GET" && url.pathname === `${BASE}/export`) {
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "X-Divina-Base-Hash": "a".repeat(64),
      });
      return res.end(state.exportMarkdown);
    }
    return problem(404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function finding(over: { matches: { promiseId: string; approvalIds?: string[] }[]; approvals?: { id: string; status: string }[] }) {
  return {
    id: FINDING_ID, repo: "acme/web", prRef: "acme/web#7", headSha: null, ref: null, via: "action",
    severity: "block", verdict: null, reportedBy: "token:abc", createdAt: "2026-12-01T10:00:00.000Z",
    matches: over.matches.map(({ promiseId }) => ({ promiseId, promiseRev: 1, reasons: [] })),
    approvalState: over.approvals ?? [],
  };
}
