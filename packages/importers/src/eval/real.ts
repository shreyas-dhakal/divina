import Anthropic from "@anthropic-ai/sdk";
import { AnthropicModelClient } from "../anthropic.js";
import { chunkDocument } from "../chunker.js";
import { extractCandidates } from "../extract.js";
import { buildPrompt } from "../prompt.js";
import { loadApprovedFixtures } from "./approved.js";
import { Budget, BudgetExceededError, costUsd, estimatePromptTokens, type BudgetLimits } from "./budget.js";
import { overallOf, scoreDocument, type DocScore, type EvalReport } from "./run.js";

export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

export interface RealEvalSettings extends BudgetLimits {
  provider: "anthropic";
  model: string;
  fixturesDir: string;
  /** Nothing outside this directory is ever sent. */
  approvedDir: string | undefined;
  dryRun: boolean;
  /** max_tokens for each request; also the output half of the per-call worst case. */
  maxOutputTokens: number;
}

export type SourceStatus = "completed" | "budget-halted" | "error" | "not-run" | "planned";

export interface SourceResult {
  documentId: string;
  title: string;
  kind: string;
  status: SourceStatus;
  note?: string;
  /** Present when the source was scored (status "completed"). */
  score?: DocScore;
  /** Dry-run (and real-run) plan numbers. */
  plannedCalls: number;
  estimatedInputTokens: number;
}

export interface RealEvalReport {
  schema: 1;
  mode: "dry-run" | "real";
  outcome: "dry-run" | "completed" | "budget-halted" | "failed";
  banner: string;
  startedAt: string;
  settings: {
    provider: string;
    model: string;
    fixturesDir: string;
    approvedDir: string;
    maxTokens: number;
    maxCostUsd: number | null;
    pricingUsdPerMTok: { input: number; output: number } | null;
    maxOutputTokens: number;
    tokenEstimate: string;
  };
  plan: { calls: number; estimatedInputTokens: number; worstCaseTokens: number; worstCaseCostUsd: number | null; fitsWithinCaps: boolean };
  usage: { calls: number; inputTokens: number; outputTokens: number; costUsd: number | null };
  perSource: SourceResult[];
  /** Over completed sources only. */
  overall: EvalReport["overall"] | null;
}

export const DRY_RUN_BANNER = "DRY RUN: nothing was sent and no API client was created. Token and cost figures are worst-case estimates, not measurements.";
export const REAL_RUN_BANNER = "REAL MODEL RUN on the approved fixtures only. A measurement of this model on these documents; not a general accuracy claim.";

const TOKEN_ESTIMATE_NOTE = "ceil(characters / 3) per prompt; deliberately high. Billed usage is what the caps are checked against after each call.";

/** Minimal slice of the SDK the runner needs; tests inject a recorded implementation. */
export type RunnerSdk = Pick<Anthropic, "messages">;

export interface RealEvalOptions {
  settings: RealEvalSettings;
  /** Defaults to env ANTHROPIC_API_KEY. Never written to a report. */
  apiKey?: string;
  /** Injected SDK (tests). When absent a real SDK client is built, but never on a dry run. */
  sdk?: RunnerSdk;
  now?: () => Date;
}

export async function runRealEval(opts: RealEvalOptions): Promise<RealEvalReport> {
  const { settings } = opts;
  const budget = new Budget({ maxTokens: settings.maxTokens, maxCostUsd: settings.maxCostUsd, pricing: settings.pricing });
  if (!Number.isInteger(settings.maxOutputTokens) || settings.maxOutputTokens <= 0) throw new Error("max-output-tokens must be a positive integer");

  // All approval checks run first, in dry-run too, so a dry run proves what a real run would be allowed to send.
  const docs = loadApprovedFixtures(settings.fixturesDir, settings.approvedDir);

  const planned = docs.map(({ doc }) => {
    const prompts = chunkDocument(doc.text).map((c) => buildPrompt(doc, c));
    return { plannedCalls: prompts.length, estimatedInputTokens: prompts.reduce((n, p) => n + estimatePromptTokens(p), 0) };
  });
  const calls = planned.reduce((n, p) => n + p.plannedCalls, 0);
  const estIn = planned.reduce((n, p) => n + p.estimatedInputTokens, 0);
  const worstTokens = estIn + calls * settings.maxOutputTokens;
  const worstCost = settings.pricing ? costUsd(settings.pricing, estIn, calls * settings.maxOutputTokens) : null;
  const fits = worstTokens <= settings.maxTokens && (settings.maxCostUsd === undefined || worstCost === null || worstCost <= settings.maxCostUsd);

  const base = {
    schema: 1 as const,
    startedAt: (opts.now ?? (() => new Date()))().toISOString(),
    settings: {
      provider: settings.provider,
      model: settings.model,
      fixturesDir: settings.fixturesDir,
      approvedDir: settings.approvedDir!,
      maxTokens: settings.maxTokens,
      maxCostUsd: settings.maxCostUsd ?? null,
      pricingUsdPerMTok: settings.pricing ? { input: settings.pricing.inputPerMTok, output: settings.pricing.outputPerMTok } : null,
      maxOutputTokens: settings.maxOutputTokens,
      tokenEstimate: TOKEN_ESTIMATE_NOTE,
    },
    plan: { calls, estimatedInputTokens: estIn, worstCaseTokens: worstTokens, worstCaseCostUsd: worstCost, fitsWithinCaps: fits },
  };
  const row = (i: number, status: SourceStatus, extra: Partial<SourceResult> = {}): SourceResult => ({
    documentId: docs[i]!.doc.id,
    title: docs[i]!.doc.title,
    kind: docs[i]!.doc.kind,
    status,
    ...planned[i]!,
    ...extra,
  });

  if (settings.dryRun) {
    return {
      ...base,
      mode: "dry-run",
      outcome: "dry-run",
      banner: DRY_RUN_BANNER,
      usage: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: null },
      perSource: docs.map((_, i) => row(i, "planned")),
      overall: null,
    };
  }

  const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!opts.sdk && !apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const client = new AnthropicModelClient({
    model: settings.model,
    apiKey,
    maxTokens: settings.maxOutputTokens,
    // Restricted documents are refused by loadApprovedFixtures, so this stays false.
    allowRestricted: false,
    beforeRequest: (prompt, maxTokens) => budget.reserve(prompt, maxTokens),
    onUsage: (u) => budget.record(u),
    ...(opts.sdk ? { client: opts.sdk } : {}),
  });

  const perSource: SourceResult[] = [];
  const scores: DocScore[] = [];
  let outcome: RealEvalReport["outcome"] = "completed";
  for (let i = 0; i < docs.length; i++) {
    if (outcome !== "completed") {
      perSource.push(row(i, "not-run"));
      continue;
    }
    try {
      const score = scoreDocument(docs[i]!.doc, docs[i]!.expected, await extractCandidates(docs[i]!.doc, client));
      scores.push(score);
      perSource.push(row(i, "completed", { score }));
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        outcome = "budget-halted";
        perSource.push(row(i, "budget-halted", { note: e.message }));
      } else {
        outcome = "failed";
        let msg = e instanceof Error ? e.message : String(e);
        if (apiKey) msg = msg.split(apiKey).join("[redacted]");
        perSource.push(row(i, "error", { note: msg }));
      }
    }
  }

  return {
    ...base,
    mode: "real",
    outcome,
    banner: REAL_RUN_BANNER,
    usage: { calls: budget.calls, inputTokens: budget.inputTokens, outputTokens: budget.outputTokens, costUsd: budget.spentUsd ?? null },
    perSource,
    overall: scores.length ? overallOf(scores) : null,
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const usd = (x: number | null) => (x === null ? "n/a" : `$${x.toFixed(4)}`);
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");

export function formatMarkdown(r: RealEvalReport): string {
  const s = r.settings;
  const L: string[] = [
    `# Importer extraction eval (${r.mode})`,
    "",
    `> ${r.banner}`,
    "",
    `Outcome: **${r.outcome}**. Started ${r.startedAt}.`,
    "",
    "## Run settings",
    "",
    `- Provider / model: ${s.provider} / \`${s.model}\``,
    `- Fixtures: \`${s.fixturesDir}\`, approved directory: \`${s.approvedDir}\``,
    `- Token cap: ${s.maxTokens}; cost cap: ${s.maxCostUsd === null ? "none" : `$${s.maxCostUsd}`}; max output tokens per call: ${s.maxOutputTokens}`,
    `- Prices (USD per million tokens, operator-supplied): ${s.pricingUsdPerMTok ? `input ${s.pricingUsdPerMTok.input}, output ${s.pricingUsdPerMTok.output}` : "not given"}`,
    `- Input token estimate: ${s.tokenEstimate}`,
    "",
    "## Plan and usage",
    "",
    `- Planned calls: ${r.plan.calls}; estimated input tokens ${r.plan.estimatedInputTokens}; worst case ${r.plan.worstCaseTokens} tokens (${usd(r.plan.worstCaseCostUsd)}); fits within caps: ${r.plan.fitsWithinCaps ? "yes" : "no"}`,
    `- Actual: ${r.usage.calls} calls, ${r.usage.inputTokens} input + ${r.usage.outputTokens} output tokens, cost ${usd(r.usage.costUsd)}`,
    "",
    "## Per source",
    "",
    "| Source | Status | Expected | Candidates | Matched | Recall | Precision | Rejected | Unconverted |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const p of r.perSource) {
    const d = p.score;
    L.push(
      d
        ? `| ${cell(p.documentId)} | ${p.status} | ${d.expected} | ${d.candidates} | ${d.truePositives} | ${pct(d.recall)} | ${pct(d.precision)} | ${d.rejected} | ${d.unconverted} |`
        : `| ${cell(p.documentId)} | ${p.status}${p.note ? `: ${cell(p.note)}` : ""} | | | | | | | |`,
    );
  }
  if (r.overall) {
    const o = r.overall;
    L.push(`| **overall (completed sources)** | | ${o.expected} | ${o.candidates} | ${o.truePositives} | ${pct(o.recall)} | ${pct(o.precision)} | | |`);
  }
  for (const p of r.perSource) {
    const d = p.score;
    if (!d) continue;
    L.push("", `### ${p.documentId}: missed clauses (${d.missed.length})`, "");
    L.push(...(d.missed.length ? d.missed.map((q) => `- ${cell(q)}`) : ["None."]));
    L.push("", `### ${p.documentId}: unconverted clauses (${d.unconvertedClauses.length})`, "");
    L.push(...(d.unconvertedClauses.length ? d.unconvertedClauses.map((u) => `- ${cell(u.quote)} (reason: ${cell(u.reason)})`) : ["None."]));
  }
  L.push("");
  return L.join("\n");
}
