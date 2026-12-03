import type { ModelClient, ModelPrompt, OutputSchema } from "./model.js";

/** Canned model replies keyed by document id. Whatever is in here is returned verbatim, so a test can make
 * the "model" misbehave. */
export type RecordedResponses = Record<string, unknown>;

/** A ModelClient that replays recorded/hand-written responses. No network. Never a measure of real accuracy. */
export class RecordedModelClient implements ModelClient {
  readonly id = "recorded-fake";
  readonly calls: ModelPrompt[] = [];
  constructor(
    private readonly responses: RecordedResponses,
    readonly allowRestricted = false,
  ) {}

  async complete<T>(prompt: ModelPrompt, schema: OutputSchema<T>): Promise<T> {
    this.calls.push(prompt);
    const id = /^DOCUMENT_ID: (.*)$/m.exec(prompt.user)?.[1];
    const reply = id === undefined ? undefined : this.responses[id];
    return schema.parse(reply ?? { candidates: [], unconverted: [] });
  }
}
