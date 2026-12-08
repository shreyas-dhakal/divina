import { RestrictedDocumentError } from "./extract.js";
import { ModelRefusalError } from "./model.js";

/** Retry policy for a durable extraction job. Pure: the server owns the table, this owns the rules. */
export interface RetryPolicy {
  /** Total attempts, including the first. Default 5. */
  maxAttempts: number;
  /** Delay before the second attempt, ms. Default 30 000. */
  baseDelayMs: number;
  /** Ceiling for any single delay, ms. Default 900 000 (15 min). */
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 900_000 };

/**
 * Delay before attempt `failedAttempts + 1`: base * 2^(failedAttempts - 1), capped, with up to 20% jitter taken
 * off (never added, so the cap holds). `random` is injectable so tests are deterministic.
 */
export function retryDelayMs(failedAttempts: number, policy: RetryPolicy = DEFAULT_RETRY_POLICY, random: () => number = Math.random): number {
  const exponent = Math.min(Math.max(failedAttempts - 1, 0), 30);
  const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent);
  return Math.max(0, Math.floor(raw * (1 - 0.2 * random())));
}

export interface ExtractionFailure {
  /** Stable code stored on the import. Never contains provider or document text. */
  code: string;
  /** A permanent failure goes straight to `failed`; a transient one is retried with backoff. */
  retryable: boolean;
}

/**
 * Classifies an error thrown while extracting. Anything unknown is treated as transient, because the model and
 * network are the usual cause and a retry is cheap; the attempt cap still bounds it.
 */
export function classifyExtractionError(error: unknown): ExtractionFailure {
  if (error instanceof RestrictedDocumentError) return { code: "restricted_not_allowed", retryable: false };
  if (error instanceof ModelRefusalError) return { code: "model_refused", retryable: false };
  return { code: "extraction_failed", retryable: true };
}
