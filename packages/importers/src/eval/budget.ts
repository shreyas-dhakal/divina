import type { ModelPrompt } from "../model.js";

export interface Pricing {
  /** USD per million input tokens. Supplied by the operator; this package ships no price list. */
  inputPerMTok: number;
  /** USD per million output tokens. */
  outputPerMTok: number;
}

export interface BudgetLimits {
  /** Hard cap on input + output tokens across the whole run. */
  maxTokens: number;
  /** Optional hard cap in USD. Requires `pricing`. */
  maxCostUsd?: number;
  pricing?: Pricing;
}

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

/** Deliberately pessimistic (real English text is nearer 4 chars per token), so the estimate errs high. */
export const CHARS_PER_TOKEN_ESTIMATE = 3;

export const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
export const estimatePromptTokens = (p: ModelPrompt): number => estimateTokens(p.system) + estimateTokens(p.user);

export function costUsd(pricing: Pricing, inputTokens: number, outputTokens: number): number {
  return (inputTokens * pricing.inputPerMTok + outputTokens * pricing.outputPerMTok) / 1_000_000;
}

export function validateLimits(l: BudgetLimits): void {
  if (!Number.isFinite(l.maxTokens) || l.maxTokens <= 0) throw new Error("A positive token cap (max-tokens) is required");
  if (l.maxCostUsd !== undefined) {
    if (!Number.isFinite(l.maxCostUsd) || l.maxCostUsd <= 0) throw new Error("max-cost-usd must be a positive number");
    if (!l.pricing) throw new Error("max-cost-usd needs --price-in-per-mtok and --price-out-per-mtok (this package ships no price list)");
  }
  if (l.pricing) {
    for (const v of [l.pricing.inputPerMTok, l.pricing.outputPerMTok]) {
      if (!Number.isFinite(v) || v < 0) throw new Error("Prices must be non-negative numbers (USD per million tokens)");
    }
  }
}

/**
 * Tracks spend and refuses to START any request whose worst case would cross a cap.
 * Worst case = estimated input + the request's max output tokens (the API enforces the output bound).
 * Input is an estimate, so billed usage is recorded after each response and the next request is gated on it.
 */
export class Budget {
  inputTokens = 0;
  outputTokens = 0;
  calls = 0;

  constructor(readonly limits: BudgetLimits) {
    validateLimits(limits);
  }

  get totalTokens(): number {
    return this.inputTokens + this.outputTokens;
  }

  get spentUsd(): number | undefined {
    return this.limits.pricing ? costUsd(this.limits.pricing, this.inputTokens, this.outputTokens) : undefined;
  }

  /** Throws BudgetExceededError if this request could push the run over a cap. */
  reserve(prompt: ModelPrompt, maxOutputTokens: number): void {
    const estIn = estimatePromptTokens(prompt);
    if (this.totalTokens + estIn + maxOutputTokens > this.limits.maxTokens) {
      throw new BudgetExceededError(
        `Token cap ${this.limits.maxTokens} would be exceeded (spent ${this.totalTokens}, next call worst case ${estIn + maxOutputTokens})`,
      );
    }
    const { pricing, maxCostUsd } = this.limits;
    if (pricing && maxCostUsd !== undefined) {
      const worst = costUsd(pricing, this.inputTokens + estIn, this.outputTokens + maxOutputTokens);
      if (worst > maxCostUsd) {
        throw new BudgetExceededError(`Cost cap $${maxCostUsd} would be exceeded (spent $${this.spentUsd!.toFixed(4)}, worst case $${worst.toFixed(4)})`);
      }
    }
    this.calls++;
  }

  record(usage: { inputTokens: number; outputTokens: number }): void {
    this.inputTokens += usage.inputTokens;
    this.outputTokens += usage.outputTokens;
  }
}
