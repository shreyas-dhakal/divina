import { writeFileSync } from "node:fs";
import { RecordedModelClient } from "../recorded.js";
import { formatReport, loadRecorded, runEval } from "./run.js";

export const FAKE_BANNER =
  "FAKE CLIENT: replays hand-written responses (fixtures/recorded/recorded.json). No model was called. These numbers test the harness only and say NOTHING about real model accuracy.";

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
    throw new Error("--client anthropic was removed: it had no budget cap or approved-fixtures check. Use `pnpm --filter @getdivina/importers eval:real` (see README#evaluation).");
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
