import { z } from "zod";

/** Schema handed to a ModelClient: JSON schema for the provider, a parser for us. */
export interface OutputSchema<T> {
  name: string;
  jsonSchema: Record<string, unknown>;
  parse(raw: unknown): T;
}

export interface ModelPrompt {
  system: string;
  user: string;
}

export interface ModelClient {
  /** Recorded as `model:<id>` on the import. */
  readonly id: string;
  /** Must be true before a `restricted` document is sent. Default false. */
  readonly allowRestricted?: boolean;
  complete<T>(prompt: ModelPrompt, schema: OutputSchema<T>): Promise<T>;
}

/** The provider declined to answer. Retrying the same document will not help. */
export class ModelRefusalError extends Error {
  constructor(message = "Model refused the request") {
    super(message);
    this.name = "ModelRefusalError";
  }
}

const kv = z.object({ key: z.string(), value: z.string() });

/** Unknown keys are stripped (zod default), never passed on. */
export const rawCandidateSchema = z.object({
  quote: z.string(),
  promise: z.string(),
  value: z.array(kv).default([]),
  scope: z.array(kv).default([]),
  severity: z.enum(["block", "review", "info"]),
  owner: z.string().optional(),
  confidence: z.number(),
  rationale: z.string(),
});

export const rawExtractionSchema = z.object({
  candidates: z.array(z.unknown()),
  unconverted: z.array(z.object({ quote: z.string(), reason: z.string() })).default([]),
});

export type RawCandidate = z.infer<typeof rawCandidateSchema>;
export type RawExtraction = z.infer<typeof rawExtractionSchema>;

const kvJson = {
  type: "array",
  items: {
    type: "object",
    properties: { key: { type: "string" }, value: { type: "string" } },
    required: ["key", "value"],
    additionalProperties: false,
  },
};

export const extractionJsonSchema = {
  type: "object",
  properties: {
    candidates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          quote: { type: "string" },
          promise: { type: "string" },
          value: kvJson,
          scope: kvJson,
          severity: { type: "string", enum: ["block", "review", "info"] },
          owner: { type: "string" },
          confidence: { type: "number" },
          rationale: { type: "string" },
        },
        required: ["quote", "promise", "value", "scope", "severity", "confidence", "rationale"],
        additionalProperties: false,
      },
    },
    unconverted: {
      type: "array",
      items: {
        type: "object",
        properties: { quote: { type: "string" }, reason: { type: "string" } },
        required: ["quote", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["candidates", "unconverted"],
  additionalProperties: false,
};

export const extractionSchema: OutputSchema<RawExtraction> = {
  name: "divina_candidate_promises",
  jsonSchema: extractionJsonSchema,
  parse: (raw) => rawExtractionSchema.parse(raw),
};
