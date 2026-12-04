import { createHash } from "node:crypto";
import { HostedError, type HostedClient, type Impact } from "@getdivina/remote-store";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** Hosted-only tools. Registered by `createServer` only when a `HostedClient` is supplied (remote store). */

const MAX_SUMMARY = 1200;
const MAX_OUTCOME = 500;
const slug = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/).describe("Promise ID, e.g. refund-window-annual.");

type Reporter = (data: Record<string, unknown>) => CallToolResult;

/** Counts are numbers, or strings such as "<5" when the server suppresses small counts. Shown verbatim, never computed. */
export type CountValue = number | string;

export function formatImpact(impact: Impact): Record<string, unknown> {
  if (impact.mode === "link-only") {
    return {
      mode: "link-only",
      link: impact.url,
      note: "This project does not expose counts to agents. Give the human this link (relative to the Divina server); do not guess numbers.",
    };
  }
  return {
    mode: "counts",
    promises: impact.promises.map(({ id, accounts, conflicting, warnings }) => ({
      id,
      accountsInScope: accounts.inScope as CountValue,
      accountsConflicting: conflicting.count as CountValue,
      warnings,
    })),
    note: "Counts only; no customer names. A value such as \"<5\" is a suppressed small count, so quote it as given.",
  };
}

/** Rejects anything that looks like a diff or code block. HostedClient re-checks diff headers on its own. */
export function looksLikeCode(value: string): boolean {
  return /```|~~~/.test(value) || /^[ \t]*(?:diff --git |@@ [-+]|(?:---|\+\+\+) [ab]\/|index [0-9a-f]{6,}\.\.[0-9a-f]{6,})/m.test(value);
}

const unreachable = "Hosted Divina server unreachable (network error or timeout). Nothing was sent or recorded. Continue without hosted data, tell the human, and do not retry in a loop.";

/** Short, fixed-wording tool errors. Never includes the token, URL or the server's own message text. */
export function describeError(error: unknown, scope: string): string {
  if (!(error instanceof HostedError)) return "Hosted Divina call failed unexpectedly.";
  const { status, code } = error;
  if (status === 0 && (code === "network_error" || code === "timeout")) return unreachable;
  if (status === 0) return `Request not sent: ${error.message}`;
  if (code === "invalid_response") return "Hosted Divina returned a response this client cannot read. Update @getdivina/mcp.";
  if (status === 401) return "Hosted Divina rejected the token (401). Ask the human to check DIVINA_TOKEN.";
  if (status === 403) return `The token is not allowed to do this (403). It needs the ${scope} scope for this project.`;
  if (status === 404) return "Not found (404). Check the promise or approval ID and that DIVINA_PROJECT is correct.";
  if (status === 409) return `Conflicting request (409, ${code}). Do not retry; tell the human.`;
  if (status === 400 || status === 413 || status === 422) return `The server rejected the request as invalid (${status}, ${code}). Check the arguments, for example that prUrl is an https link with no query or fragment.`;
  if (status === 429) return "Rate limited (429). Wait before trying again.";
  if (status >= 500) return `Hosted Divina had a server error (${status}). Nothing is known to be recorded; tell the human.`;
  return `Hosted Divina request failed (HTTP ${status}, ${code}).`;
}

export function registerHostedTools(server: McpServer, client: HostedClient, result: Reporter): void {
  const failure = (error: unknown, scope: string): CallToolResult => ({
    isError: true,
    content: [{ type: "text", text: describeError(error, scope) }],
  });
  const refuse = (message: string): CallToolResult => ({ isError: true, content: [{ type: "text", text: message }] });

  server.registerTool("get_impact", {
    description: "Call before changing behaviour that a promise covers (after promises_for_files or promises_for_diff names it) to learn how many customer accounts are in scope and how many conflict. Returns counts only per promise, never customer names or contract text. A count may be a suppressed string like \"<5\"; quote it as given and never estimate. If the project hides counts you get a link instead; pass it to the human. Needs the impact:read scope.",
    inputSchema: { promiseIds: z.array(slug).min(1).max(100).describe("Distinct promise IDs from list_promises or promises_for_*.") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ promiseIds }) => {
    try {
      return result(formatImpact(await client.getImpact(promiseIds)));
    } catch (error) {
      return failure(error, "impact:read");
    }
  });

  server.registerTool("request_decision", {
    description: `Call ONLY when the task deliberately conflicts with a promise itself (e.g. new pricing vs. an existing contract term) and only a human can decide. It asks the promise's owner to approve, reject or grant an exception. Write business-level text: what changes, which promise, who is affected. Never paste code, diffs or customer data (refused; summary max ${MAX_SUMMARY} chars, requestedOutcome max ${MAX_OUTCOME}). prUrl must be the https link to the pull request, without query or fragment. After this call STOP: tell the human the approval ID, do not edit the promise or the code to make the conflict disappear, and do not proceed until a human decides. Needs the approvals:request scope.`,
    inputSchema: {
      promiseId: slug,
      summary: z.string().min(1).max(MAX_SUMMARY).describe("Business description of the conflict. No code or diffs."),
      requestedOutcome: z.string().min(1).max(MAX_OUTCOME).describe("What decision you ask for, e.g. \"approve changing the annual refund window from 30 to 14 days\"."),
      prUrl: z.string().url().max(2048).describe("https URL of the pull request that carries the change."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ promiseId, summary, requestedOutcome, prUrl }) => {
    if (looksLikeCode(summary) || looksLikeCode(requestedOutcome)) {
      return refuse("Refused: the text looks like a diff or code block. Divina never receives source code. Describe the conflict in business terms and call again.");
    }
    const text = `${summary.trim()}\n\nRequested outcome: ${requestedOutcome.trim()}`;
    // Same request, same key: an agent retry never creates a second approval.
    const idempotencyKey = "mcp-" + createHash("sha256").update(JSON.stringify([promiseId, text, prUrl])).digest("hex");
    try {
      const status = await client.requestDecision({ kind: "promise_change", promiseId, summary: text, prUrl }, { idempotencyKey });
      return result({
        approvalId: status.id,
        state: status.state,
        routedRole: status.routedRole,
        next: "STOP. Tell the human that approval " + status.id + " is waiting for a decision and name the promise. Do NOT edit or \"fix\" the promise, and do not merge or finish the conflicting change. Check decision_status only when the human asks you to continue.",
      });
    } catch (error) {
      return failure(error, "approvals:request");
    }
  });

  server.registerTool("decision_status", {
    description: "Call only when the human asks you to continue after request_decision, to see whether the approval is still pending, approved, rejected, withdrawn or expired. Returns the state, the role that decided and when. Never returns names, emails or the decision note. Do not poll on a timer. Needs the approvals:request scope.",
    inputSchema: { approvalId: z.string().uuid().describe("Approval ID returned by request_decision.") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ approvalId }) => {
    try {
      const s = await client.getDecisionStatus(approvalId);
      const next = s.state === "pending" ? "Still waiting. Tell the human and stop."
        : s.state === "approved" ? "Approved by a human. A human still updates the promise; do not edit it yourself. You may proceed with the agreed change."
        : s.state === "rejected" ? "Rejected. Do not ship the conflicting change; adjust the code to keep the promise."
        : "Not decided (" + s.state + "). Ask the human whether to request again.";
      return result({
        approvalId: s.id, state: s.state, decision: s.decision, deciderRole: s.deciderRole, decidedAt: s.decidedAt,
        exceptionActive: s.exceptionActive, exceptionExpiresAt: s.exceptionExpiresAt, next,
      });
    } catch (error) {
      return failure(error, "approvals:request");
    }
  });

  server.registerTool("report_finding", {
    description: "Call after promises_for_diff, to record on the hosted project that a change touched promises. Sends detector metadata only: repo, PR reference, severity, a one-line business verdict, and for each promise the match reasons as kind, path and anchor. It never sends diffs, source code or excerpts, and text that looks like code is refused. Optional; use it when the human wants findings tracked. Needs the findings:write scope.",
    inputSchema: {
      repo: z.string().min(1).max(256).describe("Repository, e.g. acme/web."),
      prRef: z.string().min(1).max(280).optional().describe("Pull request reference, e.g. acme/web#12."),
      headSha: z.string().max(64).optional(),
      severity: z.enum(["ok", "info", "review", "block"]),
      verdict: z.string().max(500).optional().describe("One line in business terms. No code."),
      matches: z.array(z.strictObject({
        promiseId: slug,
        reasons: z.array(z.strictObject({
          kind: z.enum(["file", "symbol", "key", "literal"]),
          path: z.string().max(512),
          anchor: z.string().max(256),
        })).max(20).default([]),
      })).max(100),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ repo, prRef, headSha, severity, verdict, matches }) => {
    if (verdict !== undefined && (looksLikeCode(verdict) || /[\r\n]/.test(verdict))) {
      return refuse("Refused: verdict must be one line of business text, not code or a diff.");
    }
    try {
      const finding = await client.reportFinding({ repo, prRef, headSha, via: "agent", severity, verdict, matches });
      return result({
        findingId: finding.id, severity: finding.severity, promises: finding.matches.map((m) => m.promiseId),
        approvals: finding.approvalState,
      });
    } catch (error) {
      return failure(error, "findings:write");
    }
  });
}
