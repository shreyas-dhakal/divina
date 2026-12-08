import Anthropic from "@anthropic-ai/sdk";
import { ModelRefusalError, type ModelClient, type ModelPrompt, type OutputSchema } from "./model.js";

export const DEFAULT_IMPORT_MODEL = "claude-sonnet-5-5";

export interface AnthropicModelClientOptions {
  /** Default: env DIVINA_IMPORT_MODEL, else claude-sonnet-5-5. */
  model?: string;
  /** Default: env ANTHROPIC_API_KEY. */
  apiKey?: string;
  /** Per-request timeout, ms. Default 120000. */
  timeoutMs?: number;
  /** SDK-level retries for 408/409/429/5xx/connection errors. Default 3. */
  maxRetries?: number;
  /** Extra attempts when the reply is not valid JSON for the schema. Default 1. */
  validationRetries?: number;
  maxTokens?: number;
  /** Only set when this deployment may send restricted documents to the provider. Default false. */
  allowRestricted?: boolean;
  /** Called before every API request (including validation retries). Throw to abort, e.g. to enforce a budget. */
  beforeRequest?: (prompt: ModelPrompt, maxTokens: number) => void;
  /** Called with the billed token usage after every API response. */
  onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void;
  /** Injected for tests; the real SDK client otherwise. */
  client?: Pick<Anthropic, "messages">;
}

/** Anthropic-backed ModelClient. Uses structured outputs (output_config.format) and re-validates with the schema. */
export class AnthropicModelClient implements ModelClient {
  readonly id: string;
  readonly allowRestricted: boolean;
  private readonly sdk: Pick<Anthropic, "messages">;
  private readonly model: string;
  private readonly validationRetries: number;
  private readonly maxTokens: number;
  private readonly beforeRequest?: AnthropicModelClientOptions["beforeRequest"];
  private readonly onUsage?: AnthropicModelClientOptions["onUsage"];

  constructor(opts: AnthropicModelClientOptions = {}) {
    this.model = opts.model ?? process.env.DIVINA_IMPORT_MODEL ?? DEFAULT_IMPORT_MODEL;
    this.id = this.model;
    this.allowRestricted = opts.allowRestricted ?? false;
    this.validationRetries = opts.validationRetries ?? 1;
    this.maxTokens = opts.maxTokens ?? 16000;
    this.beforeRequest = opts.beforeRequest;
    this.onUsage = opts.onUsage;
    if (opts.client) {
      this.sdk = opts.client;
    } else {
      const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
      this.sdk = new Anthropic({ apiKey, timeout: opts.timeoutMs ?? 120_000, maxRetries: opts.maxRetries ?? 3 });
    }
  }

  async complete<T>(prompt: ModelPrompt, schema: OutputSchema<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.validationRetries; attempt++) {
      this.beforeRequest?.(prompt, this.maxTokens);
      const res = await this.sdk.messages.create({
        model: this.model,
        max_tokens: this.maxTokens,
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
        output_config: { format: { type: "json_schema", schema: schema.jsonSchema } },
      });
      if (this.onUsage && res.usage) {
        const u = res.usage as unknown as Record<string, number | null | undefined>;
        const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
        this.onUsage({
          inputTokens: n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens"),
          outputTokens: n("output_tokens"),
        });
      }
      if (res.stop_reason === "refusal") throw new ModelRefusalError();
      if (res.stop_reason === "max_tokens") {
        lastErr = new Error("Model output was truncated (max_tokens)");
        continue;
      }
      const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
      try {
        return schema.parse(JSON.parse(text));
      } catch (e) {
        lastErr = e;
      }
    }
    throw new Error(`Model output failed validation: ${(lastErr as Error).message}`);
  }
}
