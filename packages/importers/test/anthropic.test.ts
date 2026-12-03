import { describe, expect, it } from "vitest";
import { AnthropicModelClient, DEFAULT_IMPORT_MODEL } from "../src/anthropic.js";
import { extractionSchema } from "../src/model.js";

type Reply = { stop_reason: string; content: { type: string; text?: string }[] };
const fake = (replies: Reply[]) => {
  const calls: any[] = [];
  return {
    calls,
    client: { messages: { create: async (p: any) => { calls.push(p); return replies.shift(); } } } as any,
  };
};
const ok = (o: unknown): Reply => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(o) }] });
const prompt = { system: "s", user: "u" };

describe("AnthropicModelClient (mocked SDK, no network)", () => {
  it("defaults the model, sends the JSON schema as structured output, and parses the reply", async () => {
    delete process.env.DIVINA_IMPORT_MODEL;
    const f = fake([ok({ candidates: [], unconverted: [] })]);
    const c = new AnthropicModelClient({ client: f.client });
    expect(c.id).toBe(DEFAULT_IMPORT_MODEL);
    expect(DEFAULT_IMPORT_MODEL).toBe("claude-sonnet-5-5");
    await c.complete(prompt, extractionSchema);
    expect(f.calls[0].model).toBe("claude-sonnet-5-5");
    expect(f.calls[0].output_config.format).toEqual({ type: "json_schema", schema: extractionSchema.jsonSchema });
    expect(f.calls[0].tool_choice).toBeUndefined();
  });

  it("reads the model from DIVINA_IMPORT_MODEL", () => {
    process.env.DIVINA_IMPORT_MODEL = "claude-haiku-5-5";
    try {
      expect(new AnthropicModelClient({ client: fake([]).client }).id).toBe("claude-haiku-5-5");
    } finally {
      delete process.env.DIVINA_IMPORT_MODEL;
    }
  });

  it("requires an API key when no client is injected", () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      expect(() => new AnthropicModelClient()).toThrow(/ANTHROPIC_API_KEY/);
    } finally {
      if (saved) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("retries once on invalid output, then succeeds", async () => {
    const f = fake([{ stop_reason: "end_turn", content: [{ type: "text", text: "not json" }] }, ok({ candidates: [], unconverted: [] })]);
    await new AnthropicModelClient({ client: f.client }).complete(prompt, extractionSchema);
    expect(f.calls).toHaveLength(2);
  });

  it("fails after validation retries are exhausted, and on refusal", async () => {
    const bad = (): Reply => ({ stop_reason: "end_turn", content: [{ type: "text", text: '{"candidates":"x"}' }] });
    await expect(new AnthropicModelClient({ client: fake([bad(), bad()]).client }).complete(prompt, extractionSchema)).rejects.toThrow(/failed validation/);
    await expect(
      new AnthropicModelClient({ client: fake([{ stop_reason: "refusal", content: [] }]).client }).complete(prompt, extractionSchema),
    ).rejects.toThrow(/refused/);
  });
});
