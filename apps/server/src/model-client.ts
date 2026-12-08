import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { AgentCliModelClient, AnthropicModelClient, type AgentCliName, type ModelClient } from "@getdivina/importers";

export const EXTRACTION_SETUP_HINT =
  "Set DIVINA_EXTRACTION=on and either DIVINA_EXTRACTION_AGENT=claude|codex (uses the signed-in agent CLI on PATH) or ANTHROPIC_API_KEY";

function onPath(name: string, env: NodeJS.ProcessEnv): boolean {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch { /* keep looking */ }
  }
  return false;
}

/**
 * The one place the default extraction model is chosen. DIVINA_EXTRACTION_AGENT: `claude` | `codex` | `auto`
 * (default `auto`: ANTHROPIC_API_KEY if set, else the first of claude/codex on PATH). An explicit agent wins over a key.
 * Returns undefined when nothing is available.
 */
export function createModelClient(env: NodeJS.ProcessEnv = process.env): ModelClient | undefined {
  const allowRestricted = env.DIVINA_EXTRACTION_ALLOW_RESTRICTED === "on";
  const choice = (env.DIVINA_EXTRACTION_AGENT ?? "auto").trim().toLowerCase();
  if (choice === "claude" || choice === "codex") {
    return new AgentCliModelClient({ agent: choice, allowRestricted });
  }
  if (choice !== "auto" && choice !== "") {
    throw new Error(`DIVINA_EXTRACTION_AGENT must be claude, codex or auto (got "${choice}")`);
  }
  if (env.ANTHROPIC_API_KEY) return new AnthropicModelClient({ allowRestricted, apiKey: env.ANTHROPIC_API_KEY });
  const agent = (["claude", "codex"] as AgentCliName[]).find((a) => onPath(a, env));
  return agent ? new AgentCliModelClient({ agent, allowRestricted }) : undefined;
}
