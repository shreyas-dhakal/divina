import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Budget, BudgetExceededError } from "../src/eval/budget.js";
import { loadApprovedFixtures, UnapprovedFixtureError } from "../src/eval/approved.js";
import { formatMarkdown, runRealEval, type RealEvalSettings } from "../src/eval/real.js";
import { settingsFromArgs } from "../src/eval/real-cli.js";
import { FIXTURES_DIR, loadRecorded } from "../src/eval/run.js";

/** SDK stand-in that replays the recorded responses (same data as the fake-client eval) and reports usage. */
function recordedSdk(opts: { inputTokens?: number; outputTokens?: number } = {}) {
  const responses = loadRecorded();
  const calls: any[] = [];
  const sdk = {
    messages: {
      create: async (p: any) => {
        calls.push(p);
        const id = /^DOCUMENT_ID: (.*)$/m.exec(p.messages[0].content)?.[1];
        const reply = (id && responses[id]) || { candidates: [], unconverted: [] };
        return {
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify(reply) }],
          usage: { input_tokens: opts.inputTokens ?? 1000, output_tokens: opts.outputTokens ?? 200 },
        };
      },
    },
  } as any;
  return { sdk, calls };
}

const settings = (over: Partial<RealEvalSettings> = {}): RealEvalSettings => ({
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  fixturesDir: FIXTURES_DIR,
  approvedDir: FIXTURES_DIR,
  dryRun: false,
  maxTokens: 1_000_000,
  maxOutputTokens: 4096,
  ...over,
});

const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));

describe("approved fixtures", () => {
  it("requires an explicit approved directory", () => {
    expect(() => loadApprovedFixtures(FIXTURES_DIR, undefined)).toThrow(/approved-fixtures directory is required/);
  });

  it("refuses fixtures outside the approved directory", () => {
    expect(() => loadApprovedFixtures(FIXTURES_DIR, tmp("approved-"))).toThrow(UnapprovedFixtureError);
  });

  it("refuses a document that symlinks out of the approved directory, and restricted documents", () => {
    const root = tmp("fx-");
    const approved = path.join(root, "approved");
    mkdirSync(approved);
    const secret = path.join(root, "secret.md");
    writeFileSync(secret, "Customers get 30 days notice before any change.");
    symlinkSync(secret, path.join(approved, "doc.md"));
    const label = (sensitivity: string) =>
      JSON.stringify({ documents: [{ id: "x", file: "doc.md", kind: "terms", sensitivity, title: "X", expected: ["Customers get 30 days notice before any change."] }] });
    writeFileSync(path.join(approved, "labels.json"), label("public"));
    expect(() => loadApprovedFixtures(approved, approved)).toThrow(/outside the approved directory/);

    const real = tmp("fx2-");
    writeFileSync(path.join(real, "doc.md"), "Customers get 30 days notice before any change.");
    writeFileSync(path.join(real, "labels.json"), label("restricted"));
    expect(() => loadApprovedFixtures(real, real)).toThrow(/restricted/);
  });

  it("accepts the bundled synthetic fixtures when approved", () => {
    expect(loadApprovedFixtures(FIXTURES_DIR, FIXTURES_DIR)).toHaveLength(5);
  });
});

describe("budget", () => {
  it("refuses to start a call whose worst case crosses the token cap", () => {
    const b = new Budget({ maxTokens: 1000 });
    expect(() => b.reserve({ system: "s", user: "x".repeat(300) }, 950)).toThrow(BudgetExceededError);
    b.reserve({ system: "s", user: "x".repeat(300) }, 100);
    b.record({ inputTokens: 100, outputTokens: 100 });
    expect(() => b.reserve({ system: "s", user: "x".repeat(300) }, 900)).toThrow(/Token cap/);
  });

  it("enforces a cost cap only with prices", () => {
    expect(() => new Budget({ maxTokens: 10, maxCostUsd: 1 })).toThrow(/price/);
    const b = new Budget({ maxTokens: 1e9, maxCostUsd: 0.01, pricing: { inputPerMTok: 1000, outputPerMTok: 1000 } });
    expect(() => b.reserve({ system: "", user: "x".repeat(3000) }, 10_000)).toThrow(/Cost cap/);
  });

  it("requires a positive token cap", () => {
    expect(() => new Budget({ maxTokens: 0 })).toThrow(/token cap/i);
  });
});

describe("runRealEval with recorded responses (no network)", () => {
  it("dry run sends nothing, builds no client, and needs no key", async () => {
    const { sdk, calls } = recordedSdk();
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const r = await runRealEval({ settings: settings({ dryRun: true }), sdk });
      expect(calls).toHaveLength(0);
      expect(r.mode).toBe("dry-run");
      expect(r.plan.calls).toBeGreaterThanOrEqual(5);
      expect(r.plan.worstCaseTokens).toBe(r.plan.estimatedInputTokens + r.plan.calls * 4096);
      expect(r.perSource.every((s) => s.status === "planned")).toBe(true);
      expect(r.overall).toBeNull();
    } finally {
      if (saved) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("dry run still enforces the approved-directory check", async () => {
    await expect(runRealEval({ settings: settings({ dryRun: true, approvedDir: tmp("approved-") }) })).rejects.toThrow(/not under the approved/);
  });

  it("real mode needs a key unless an SDK is injected", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      await expect(runRealEval({ settings: settings() })).rejects.toThrow(/ANTHROPIC_API_KEY/);
    } finally {
      if (saved) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("scores each source, matching the fake-client numbers, and records missed and unconverted clauses", async () => {
    const { sdk, calls } = recordedSdk();
    const r = await runRealEval({ settings: settings(), sdk });
    expect(r.outcome).toBe("completed");
    expect(calls[0].model).toBe("claude-sonnet-5-5");
    expect(calls[0].max_tokens).toBe(4096);
    expect(r.perSource.map((s) => [s.documentId, s.score!.expected, s.score!.truePositives, s.score!.candidates])).toEqual([
      ["tos", 6, 5, 6], ["sla", 6, 6, 6], ["dpa", 5, 4, 4], ["support", 3, 2, 3], ["call", 3, 3, 4],
    ]);
    expect(r.perSource.find((s) => s.documentId === "tos")!.score!.missed).toHaveLength(1);
    expect(r.overall).toMatchObject({ expected: 23, truePositives: 20 });
    expect(r.usage).toMatchObject({ calls: calls.length, inputTokens: 1000 * calls.length, outputTokens: 200 * calls.length });

    const md = formatMarkdown(r);
    expect(md).toContain("claude-sonnet-5-5");
    expect(md).toContain("missed clauses (1)");
    expect(md).toContain("unconverted clauses");
    expect(JSON.parse(JSON.stringify(r)).settings.maxTokens).toBe(1_000_000);
  });

  it("halts at the token cap: later sources are not run and nothing past the cap is sent", async () => {
    const { sdk, calls } = recordedSdk({ inputTokens: 2000, outputTokens: 500 });
    const r = await runRealEval({ settings: settings({ maxTokens: 9_000, maxOutputTokens: 1000 }), sdk });
    expect(r.outcome).toBe("budget-halted");
    expect(r.usage.inputTokens + r.usage.outputTokens).toBeLessThanOrEqual(9_000);
    expect(calls.length).toBe(r.usage.calls);
    const statuses = r.perSource.map((s) => s.status);
    expect(statuses).toContain("budget-halted");
    expect(statuses[statuses.length - 1]).toBe("not-run");
    expect(formatMarkdown(r)).toContain("budget-halted");
  });

  it("computes cost from operator prices and halts at the cost cap", async () => {
    const { sdk } = recordedSdk({ inputTokens: 1000, outputTokens: 1000 });
    const r = await runRealEval({
      settings: settings({ maxCostUsd: 0.05, pricing: { inputPerMTok: 10, outputPerMTok: 10 }, maxOutputTokens: 500 }),
      sdk,
    });
    expect(r.usage.costUsd).not.toBeNull();
    expect(r.usage.costUsd!).toBeLessThanOrEqual(0.05);
    expect(r.outcome).toBe("budget-halted");
  });

  it("reports an API error without leaking the key and stops", async () => {
    const sdk = { messages: { create: async () => { throw new Error("401 bad key sk-secret-123"); } } } as any;
    const r = await runRealEval({ settings: settings(), sdk, apiKey: "sk-secret-123" });
    expect(r.outcome).toBe("failed");
    expect(JSON.stringify(r)).not.toContain("sk-secret-123");
    expect(r.perSource[1]!.status).toBe("not-run");
  });
});

describe("settingsFromArgs", () => {
  it("refuses a run with no token cap", () => {
    expect(() => settingsFromArgs(["--approved-dir", "x"], {})).toThrow(/max-tokens/);
  });
  it("reads env vars, lets flags win, and tolerates a leading --", () => {
    const { settings: s } = settingsFromArgs(["--", "--max-tokens", "500", "--dry-run"], {
      DIVINA_EVAL_APPROVED_DIR: "/a", DIVINA_EVAL_MODEL: "m", DIVINA_EVAL_MAX_TOKENS: "9",
    });
    expect(s).toMatchObject({ approvedDir: "/a", model: "m", maxTokens: 500, dryRun: true, maxOutputTokens: 4096 });
  });
  it("defaults the model and rejects half a price pair", () => {
    expect(settingsFromArgs(["--max-tokens", "1"], {}).settings.model).toBe("claude-sonnet-5-5");
    expect(() => settingsFromArgs(["--max-tokens", "1", "--price-in-per-mtok", "3"], {})).toThrow(/both prices/);
  });
});
