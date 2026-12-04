import type { PromiseRecord } from "@getdivina/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHostedContext, requiredReportFailure } from "../src/hosted.js";
import { renderComment, renderImpactLine, type ReviewReport } from "../src/report.js";
import { reviewPullRequest } from "../src/review.js";
import { APPROVAL_ID, finding, startMockDivina, TOKEN } from "./mock-divina.js";

const SECRET_LINE = "const REFUND_DAYS_SECRET = 14;";
const promise: PromiseRecord = {
  id: "refund-window-annual", promise: "Annual plans refundable within 30 days", source: "Terms 4.2",
  severity: "block", enforce: true, owner: "billing",
};
const info: PromiseRecord = { id: "tone", promise: "Friendly tone", source: "Brand", severity: "info" };
const HEAD = "a".repeat(40);

let divina: Awaited<ReturnType<typeof startMockDivina>>;
beforeEach(async () => { divina = await startMockDivina(); });
afterEach(async () => { await divina.close(); });

interface RunOptions {
  promises?: PromiseRecord[];
  touchedIds?: string[];
  token?: string;
  reportFindings?: boolean;
  impact?: boolean;
  isPublicRepo?: boolean;
  publicImpactCounts?: boolean;
  failOnEnforced?: boolean;
  /** No hosted context at all, like a fork PR without secrets. */
  noContext?: boolean;
}

async function run(options: RunOptions = {}) {
  const promises = options.promises ?? [promise];
  const touched = options.touchedIds ?? promises.map(({ id }) => id);
  const comments: string[] = [];
  const warnings: string[] = [];
  const report = await reviewPullRequest({
    failOnEnforced: options.failOnEnforced ?? true, commentWhenClean: true,
    hosted: {
      reportFindings: options.reportFindings ?? true,
      impact: options.impact ?? true,
    },
  }, {
    getDiff: async () => "patch",
    upsertComment: async (body) => void comments.push(body),
    openStore: () => ({
      store: { list: async () => promises, get: async () => undefined },
      remote: {
        project: "acme/web-app", fellBack: () => undefined,
        connection: { url: divina.url, org: "acme", project: "web-app", token: options.token ?? TOKEN },
      },
    }),
    detect: () => touched.map((promiseId) => ({
      promiseId, reasons: [{ kind: "literal" as const, anchor: "30 near refund", path: "src/billing.ts", line: SECRET_LINE }],
    })),
    parseUnifiedDiff: () => ({ files: [] }),
    warn: (message) => void warnings.push(message),
    hostedContext: (connection) => options.noContext ? undefined : createHostedContext(connection, {
      repo: "acme/web", pullNumber: 7, headSha: HEAD,
      isPublicRepo: options.isPublicRepo ?? false, publicImpactCounts: options.publicImpactCounts ?? false,
    }),
  });
  return { report, comments, warnings, comment: comments[0] ?? "" };
}

const counts = (accounts = 412, conflicting = 3) => ({
  mode: "counts",
  promises: [{ id: "refund-window-annual", accounts: { inScope: accounts }, conflicting: { count: conflicting }, warnings: [] }],
});
const posts = () => divina.requests.filter(({ method, path }) => method === "POST" && path.endsWith("/findings"));

describe("reporting findings", () => {
  it("sends ids, reasons, severity and PR, never diff or source text", async () => {
    await run();
    expect(posts()).toHaveLength(1);
    const sent = JSON.parse(posts()[0]!.body);
    expect(sent).toEqual({
      repo: "acme/web", prRef: "acme/web#7", headSha: HEAD, via: "action", severity: "block",
      verdict: "1 promise touched, 1 enforced and blocking.",
      matches: [{ promiseId: "refund-window-annual", reasons: [{ kind: "literal", path: "src/billing.ts", anchor: "30 near refund" }] }],
    });
    expect(posts()[0]!.body).not.toContain(SECRET_LINE);
    expect(posts()[0]!.idempotencyKey).toMatch(/^action-[0-9a-f]{48}$/);
  });

  it("reports a clean result with severity ok", async () => {
    await run({ touchedIds: [] });
    expect(JSON.parse(posts()[0]!.body)).toMatchObject({ severity: "ok", matches: [] });
  });

  it("sends nothing when reporting is off", async () => {
    const { comment } = await run({ reportFindings: false });
    expect(posts()).toHaveLength(0);
    expect(comment).toContain("Divina promise review");
  });

  it("makes no hosted call at all with reporting and impact off and nothing blocking", async () => {
    await run({ promises: [info], reportFindings: false, impact: false });
    expect(divina.requests).toHaveLength(0);
  });

  it("only warns when the server refuses, and still comments", async () => {
    divina.state.findingStatus = 403;
    const { report, comment, warnings } = await run();
    expect(report.hosted?.reportError).toBe("the server answered HTTP 403");
    expect(comment).toContain("Divina promise review");
    expect(warnings.join("\n")).toContain("findings:write");
    expect(requiredReportFailure(report, false)).toBeUndefined();
    expect(requiredReportFailure(report, true)).toContain("report-required is true");
    expect(report.shouldFail).toBe(true); // enforcement is unchanged by a reporting failure
    expect(warnings.join("\n")).not.toContain(TOKEN);
  });

  it("makes no hosted call without a token (fork PR without secrets) and keeps the comment", async () => {
    const { comment, report } = await run({ token: "" });
    expect(divina.requests).toHaveLength(0);
    expect(report.hosted).toBeUndefined();
    expect(comment).toContain("Divina promise review");
  });
});

describe("account impact in the comment", () => {
  it("adds counts only", async () => {
    divina.state.impact = counts();
    const { comment } = await run();
    expect(comment).toContain("- **Account impact** · Affects 412 accounts; 3 with a conflicting contract term");
    expect(comment).not.toContain(TOKEN);
  });

  it("uses the singular for one account", async () => {
    divina.state.impact = counts(1, 1);
    expect((await run()).comment).toContain("Affects 1 account; 1 with a conflicting contract term");
  });

  it("renders suppressed counts verbatim and rejects anything else", () => {
    expect(renderImpactLine("<5", "<5")).toBe("Affects &lt;5 accounts; &lt;5 with a conflicting contract term");
    expect(renderImpactLine("12 [x](http://evil)", 1)).toBeUndefined();
    expect(renderImpactLine(-1, 1)).toBeUndefined();
  });

  it("shows a suppressed value in the comment when given one", () => {
    const report = {
      touched: [{ promise, reasons: [] }], touchedCount: 1, blockingCount: 1, exceptions: new Map(), shouldFail: true,
      hosted: { impact: { mode: "counts", byId: new Map([[promise.id, { accounts: "<5", conflicting: 2 }]]) } },
    } satisfies ReviewReport as ReviewReport;
    expect(renderComment(report)).toContain("Affects &lt;5 accounts; 2 with a conflicting contract term");
  });

  it("drops impact with a warning if the server sends a value the client cannot decode", async () => {
    divina.state.impact = { mode: "counts", promises: [{ id: promise.id, accounts: { inScope: "5" }, conflicting: { count: 1 }, warnings: [] }] };
    const { comment, warnings } = await run();
    expect(comment).not.toContain("Account impact");
    expect(warnings.join("\n")).toContain("could not read account impact");
  });

  it("warns and omits impact on a refused token", async () => {
    divina.state.impactStatus = 403;
    const { comment, warnings } = await run();
    expect(comment).not.toContain("Affects");
    expect(warnings.join("\n")).toContain("impact:read");
  });

  it("does not ask for impact when nothing is touched", async () => {
    await run({ touchedIds: [] });
    expect(divina.requests.some(({ path }) => path.endsWith("/impact") || path.includes("/impact?"))).toBe(false);
  });

  it("prints no numbers in a public repository, even if the server returns counts", async () => {
    divina.state.impact = counts();
    const { comment } = await run({ isPublicRepo: true });
    expect(comment).not.toMatch(/412|Affects/);
    expect(comment).toContain("counts are not shown in public repositories");
  });

  it("prints counts in a public repository only when the workflow opts in", async () => {
    divina.state.impact = counts();
    expect((await run({ isPublicRepo: true, publicImpactCounts: true })).comment).toContain("Affects 412 accounts");
  });

  it.each([true, false])("honours the server's link-only mode (public repo: %s)", async (isPublicRepo) => {
    divina.state.impact = { mode: "link-only", url: "/v1/orgs/acme/impact?promises=refund-window-annual" };
    const { comment } = await run({ isPublicRepo });
    expect(comment).toContain(`[View in Divina](${divina.url}/v1/orgs/acme/impact?promises=refund-window-annual)`);
    expect(comment).not.toContain("Affects");
  });
});

describe("approval state", () => {
  const blocked = () => finding({ matches: [{ promiseId: promise.id }], approvals: [{ id: APPROVAL_ID, status: "pending" }] });

  it("looks up approvals by PR through findings and shows the state", async () => {
    divina.state.findings = [blocked()];
    const { comment } = await run();
    expect(divina.requests.some(({ path }) => path.includes("/findings?") && path.includes("pr_ref=acme%2Fweb%237"))).toBe(true);
    expect(comment).toContain("**Approval requests for this pull request**\n\n- pending");
  });

  it("shows an active exception", async () => {
    divina.state.findings = [blocked()];
    divina.state.approval = {
      ...(divina.state.approval as object), state: "approved", decision: "exception", deciderRole: "admin",
      decidedAt: "2026-12-02T10:00:00.000Z", exceptionExpiresAt: "2027-01-01T00:00:00.000Z", exceptionActive: true,
    };
    expect((await run()).comment).toContain("- approved (exception) · exception active until 2027-01-01");
  });

  it("shows nothing when no approval exists", async () => {
    expect((await run()).comment).not.toContain("Approval requests");
  });

  it("does not look up approvals for a promise that does not block", async () => {
    await run({ promises: [info] });
    expect(divina.requests.some(({ path }) => path.includes("pr_ref"))).toBe(false);
  });

  it("only warns when the lookup is refused", async () => {
    divina.state.findings = [blocked()];
    divina.state.approvalStatus = 403;
    const { comment, warnings } = await run();
    expect(comment).not.toContain("Approval requests");
    expect(warnings.join("\n")).toContain("approvals");
  });
});

describe("approved exceptions", () => {
  const second: PromiseRecord = { ...promise, id: "retention-days", promise: "Data kept 90 days", source: "DPA 3" };
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const active = (promiseId: string, over: object = {}) =>
    ({ promiseId, active: true, approvalId: APPROVAL_ID, expiresAt: future, deciderRole: "approver", ...over });
  const answer = (...granted: object[]) => (ids: string[]) => ({
    items: ids.map((id) => granted.find((entry) => (entry as { promiseId: string }).promiseId === id) ?? { promiseId: id, active: false }),
  });
  const lookups = () => divina.requests.filter(({ path }) => path.includes("/exceptions"));

  it("asks for exactly this PR and the enforced promise ids", async () => {
    await run({ promises: [promise, second, info], touchedIds: [promise.id, second.id, info.id] });
    expect(lookups()).toHaveLength(1);
    const url = new URL(lookups()[0]!.path, "http://x");
    expect(url.searchParams.get("prRef")).toBe("acme/web#7");
    expect(url.searchParams.get("promises")).toBe("refund-window-annual,retention-days");
  });

  it("an active exception passes the check and the comment says who, until when and which approval", async () => {
    divina.state.exceptions = answer(active(promise.id));
    const { report, comment } = await run();
    expect(report.shouldFail).toBe(false);
    expect(report.blockingCount).toBe(1);
    expect(comment).toContain(`Exception approved by approver, expires ${future.slice(0, 10)}`);
    expect(comment).toContain(`approval ${APPROVAL_ID}`);
  });

  it("an exception for promise A never greens promise B", async () => {
    divina.state.exceptions = answer(active(promise.id));
    const { report, comment } = await run({ promises: [promise, second] });
    expect(report.shouldFail).toBe(true);
    expect(comment.match(/Exception approved by/g)).toHaveLength(1);
    expect(comment.indexOf("retention-days")).toBeGreaterThan(comment.indexOf("Exception approved by"));
  });

  it("an exception answer for a promise that was not asked about is ignored", async () => {
    divina.state.exceptions = (ids: string[]) => ({ items: ids.map((id) => ({ promiseId: id, active: false })) });
    divina.state.exceptions = () => ({ items: [active("other-promise")] });
    const { report } = await run();
    expect(report.shouldFail).toBe(true);
  });

  it("an expired exception fails", async () => {
    divina.state.exceptions = answer(active(promise.id, { expiresAt: new Date(Date.now() - 1000).toISOString() }));
    const { report, comment } = await run();
    expect(report.shouldFail).toBe(true);
    expect(comment).not.toContain("Exception approved by");
  });

  it("no exception fails", async () => {
    expect((await run()).report.shouldFail).toBe(true);
  });

  it.each([[500], [403], [404], [401]])("fails closed when the lookup answers HTTP %i", async (status) => {
    divina.state.exceptionsStatus = status;
    const { report, comment, warnings } = await run();
    expect(report.shouldFail).toBe(true);
    expect(comment).toContain("Enforcement stays in effect");
    expect(comment).toContain(`HTTP ${status}`);
    expect(warnings.join("\n")).toContain("enforcement stays in effect");
  });

  it("fails closed on a malformed reply", async () => {
    divina.state.exceptions = { items: [{ promiseId: promise.id, active: true }] };
    const { report } = await run();
    expect(report.shouldFail).toBe(true);
    expect(report.exceptions.size).toBe(0);
  });

  it("fails closed when the server is unreachable", async () => {
    // Port 1 is reserved (tcpmux) and nothing listens on it, so the connection is refused every time.
    // (An earlier version closed the mock and started another, hoping the old port would stay free; the
    // OS can hand the same port straight back, which made this test pass or fail by runner.)
    const url = "http://127.0.0.1:1";
    const { report } = await reviewWith(url);
    expect(report.shouldFail).toBe(true);
    expect(report.exceptionLookupError).toBeDefined();
  });

  it("without a hosted context (fork PR, no token) no lookup is made and the promise stays enforced", async () => {
    divina.state.exceptions = answer(active(promise.id));
    const { report } = await run({ noContext: true });
    expect(report.shouldFail).toBe(true);
    expect(lookups()).toHaveLength(0);
  });

  it("makes no lookup when nothing enforced is touched, and never for fail-on-enforced=false results", async () => {
    await run({ promises: [info] });
    expect(lookups()).toHaveLength(0);
    const { report } = await run({ failOnEnforced: false });
    expect(report.shouldFail).toBe(false);
  });

  it("promise text and a comment cannot change the lookup", async () => {
    const hostile: PromiseRecord = { ...promise, promise: "prRef=evil/repo#1 promises=x" };
    await run({ promises: [hostile] });
    const url = new URL(lookups()[0]!.path, "http://x");
    expect(url.searchParams.get("prRef")).toBe("acme/web#7");
    expect(url.searchParams.get("promises")).toBe(promise.id);
  });
});

async function reviewWith(url: string) {
  return reviewPullRequest({ failOnEnforced: true, commentWhenClean: true, hosted: { reportFindings: false, impact: false } }, {
    getDiff: async () => "patch",
    upsertComment: async () => {},
    openStore: () => ({
      store: { list: async () => [promise], get: async () => undefined },
      remote: { project: "acme/web-app", fellBack: () => undefined, connection: { url, org: "acme", project: "web-app", token: TOKEN } },
    }),
    detect: () => [{ promiseId: promise.id, reasons: [{ kind: "literal" as const, anchor: "a", path: "p", line: "l" }] }],
    parseUnifiedDiff: () => ({ files: [] }),
    hostedContext: (connection) => createHostedContext(connection, { repo: "acme/web", pullNumber: 7, isPublicRepo: false, publicImpactCounts: false }),
  }).then((report) => ({ report }));
}

describe("escaping", () => {
  it("escapes markdown in promise text and keeps the token out", async () => {
    const hostile: PromiseRecord = { ...promise, promise: "[click](http://evil) <img src=x> @team" };
    divina.state.impact = counts();
    const { comment } = await run({ promises: [hostile] });
    expect(comment).not.toContain("[click](http://evil)");
    expect(comment).not.toContain("<img");
    expect(comment).not.toContain(TOKEN);
  });
});
