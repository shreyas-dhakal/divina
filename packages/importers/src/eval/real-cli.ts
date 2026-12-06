import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_IMPORT_MODEL } from "../anthropic.js";
import { DEFAULT_MAX_OUTPUT_TOKENS, formatMarkdown, runRealEval, type RealEvalSettings } from "./real.js";
import { FIXTURES_DIR } from "./run.js";

export const USAGE = `Usage: pnpm --filter @getdivina/importers eval:real -- [options]

Runs the extraction eval against a real model on APPROVED fixtures only, under a hard budget.
Every option may also be set by the env var shown. Flags win.

  --approved-dir <dir>       DIVINA_EVAL_APPROVED_DIR   Required. Nothing outside it is ever sent.
  --fixtures <dir>           DIVINA_EVAL_FIXTURES       Must be inside --approved-dir. Default: the bundled synthetic fixtures.
  --max-tokens <n>           DIVINA_EVAL_MAX_TOKENS     Required. Hard cap on input+output tokens for the run.
  --max-cost-usd <n>         DIVINA_EVAL_MAX_COST_USD   Optional hard cap; needs both prices.
  --price-in-per-mtok <n>    DIVINA_EVAL_PRICE_IN       USD per million input tokens (you supply it).
  --price-out-per-mtok <n>   DIVINA_EVAL_PRICE_OUT      USD per million output tokens (you supply it).
  --max-output-tokens <n>    DIVINA_EVAL_MAX_OUTPUT_TOKENS  Per call. Default ${DEFAULT_MAX_OUTPUT_TOKENS}.
  --model <id>               DIVINA_EVAL_MODEL          Default: DIVINA_IMPORT_MODEL, else ${DEFAULT_IMPORT_MODEL}.
  --provider <name>          DIVINA_EVAL_PROVIDER       Only "anthropic". Key from ANTHROPIC_API_KEY.
  --out-dir <dir>            DIVINA_EVAL_OUT_DIR        Where the .md and .json reports go. Default: ./eval-reports
  --dry-run                  DIVINA_EVAL_DRY_RUN=1      Validate, plan and estimate. Sends nothing, needs no key.
`;

const env = process.env;
const num = (flag: string, v: string | undefined): number | undefined => {
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${flag} must be a number, got "${v}"`);
  return n;
};

export function settingsFromArgs(argv: string[], e: NodeJS.ProcessEnv = env): { settings: RealEvalSettings; outDir: string } {
  const { values: v } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: {
      "approved-dir": { type: "string" }, fixtures: { type: "string" }, "max-tokens": { type: "string" },
      "max-cost-usd": { type: "string" }, "price-in-per-mtok": { type: "string" }, "price-out-per-mtok": { type: "string" },
      "max-output-tokens": { type: "string" }, model: { type: "string" }, provider: { type: "string" },
      "out-dir": { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" },
    },
  });
  if (v.help) throw new Error(USAGE);
  const provider = v.provider ?? e.DIVINA_EVAL_PROVIDER ?? "anthropic";
  if (provider !== "anthropic") throw new Error(`Unsupported provider "${provider}" (only "anthropic")`);

  const pin = num("price-in-per-mtok", v["price-in-per-mtok"] ?? e.DIVINA_EVAL_PRICE_IN);
  const pout = num("price-out-per-mtok", v["price-out-per-mtok"] ?? e.DIVINA_EVAL_PRICE_OUT);
  if ((pin === undefined) !== (pout === undefined)) throw new Error("Give both prices or neither");
  const maxTokens = num("max-tokens", v["max-tokens"] ?? e.DIVINA_EVAL_MAX_TOKENS);
  if (maxTokens === undefined) throw new Error("--max-tokens (or DIVINA_EVAL_MAX_TOKENS) is required: a run without a hard cap is refused");

  const settings: RealEvalSettings = {
    provider,
    model: v.model ?? e.DIVINA_EVAL_MODEL ?? e.DIVINA_IMPORT_MODEL ?? DEFAULT_IMPORT_MODEL,
    fixturesDir: v.fixtures ?? e.DIVINA_EVAL_FIXTURES ?? FIXTURES_DIR,
    approvedDir: v["approved-dir"] ?? e.DIVINA_EVAL_APPROVED_DIR,
    dryRun: v["dry-run"] ?? (e.DIVINA_EVAL_DRY_RUN === "1" || e.DIVINA_EVAL_DRY_RUN === "true"),
    maxTokens,
    maxCostUsd: num("max-cost-usd", v["max-cost-usd"] ?? e.DIVINA_EVAL_MAX_COST_USD),
    pricing: pin !== undefined && pout !== undefined ? { inputPerMTok: pin, outputPerMTok: pout } : undefined,
    maxOutputTokens: num("max-output-tokens", v["max-output-tokens"] ?? e.DIVINA_EVAL_MAX_OUTPUT_TOKENS) ?? DEFAULT_MAX_OUTPUT_TOKENS,
  };
  return { settings, outDir: v["out-dir"] ?? e.DIVINA_EVAL_OUT_DIR ?? "eval-reports" };
}

async function main(): Promise<void> {
  const { settings, outDir } = settingsFromArgs(process.argv.slice(2));
  if (!settings.dryRun && env.CI) throw new Error("Refusing to call a paid API in CI (CI is set). Use --dry-run.");

  const report = await runRealEval({ settings });
  const md = formatMarkdown(report);
  const stamp = report.startedAt.replace(/[:.]/g, "-");
  const base = path.join(outDir, `${report.mode === "dry-run" ? "dry-run" : "real"}-${settings.model.replace(/[^\w.-]/g, "_")}-${stamp}`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(`${base}.md`, md);
  process.stdout.write(`${md}\nWrote ${base}.md and ${base}.json\n`);
  if (report.outcome === "failed" || report.outcome === "budget-halted") process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
