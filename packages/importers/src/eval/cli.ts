import { writeFileSync } from "node:fs";
import { AnthropicModelClient } from "../anthropic.js";
import { RecordedModelClient } from "../recorded.js";
import { formatReport, loadRecorded, runEval } from "./run.js";

export const FAKE_BANNER =
  "FAKE CLIENT: replays hand-written responses (fixtures/recorded/recorded.json). No model was called. These numbers test the harness only and say NOTHING about real model accuracy.";
export const REAL_BANNER =
  "REAL MODEL RUN on 5 small synthetic documents. A measurement of this model on these fixtures only; not a general accuracy claim.";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (n: string) => args.includes(n);
  const val = (n: string) => args[args.indexOf(n) + 1];
  const which = flag("--client") ? val("--client") : "fake";
  const out = flag("--out") ? val("--out") : undefined;

  let text: string;
  if (which === "fake") {
    text = formatReport(await runEval(new RecordedModelClient(loadRecorded())), FAKE_BANNER);
  } else if (which === "anthropic") {
    if (process.env.CI) throw new Error("Refusing to call a paid API in CI (CI is set).");
    // Fixtures are synthetic, so allowing restricted here sends no real data.
    const client = new AnthropicModelClient({ allowRestricted: true });
    text = formatReport(await runEval(client), REAL_BANNER);
  } else {
    throw new Error(`Unknown --client "${which}" (use fake or anthropic)`);
  }
  process.stdout.write(text);
  if (out) writeFileSync(out, text);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
