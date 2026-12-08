import { describe, expect, it } from "vitest";
import {
  classifyExtractionError, DEFAULT_RETRY_POLICY, ModelRefusalError, RestrictedDocumentError, retryDelayMs,
} from "../src/index.js";

const policy = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 10_000 };

describe("retryDelayMs", () => {
  it("doubles from the base and caps at the maximum", () => {
    const none = () => 0;
    expect([1, 2, 3, 4, 5, 6, 40].map((n) => retryDelayMs(n, policy, none))).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000, 10_000]);
  });

  it("only ever shortens the delay, by at most 20%", () => {
    expect(retryDelayMs(3, policy, () => 1)).toBe(3200);
    expect(retryDelayMs(3, policy, () => 0.5)).toBe(3600);
    for (let i = 0; i < 50; i++) expect(retryDelayMs(10, policy)).toBeLessThanOrEqual(10_000);
  });

  it("has a sane default policy", () => {
    expect(DEFAULT_RETRY_POLICY.maxAttempts).toBeGreaterThan(1);
    expect(retryDelayMs(1, DEFAULT_RETRY_POLICY, () => 0)).toBe(DEFAULT_RETRY_POLICY.baseDelayMs);
  });
});

describe("classifyExtractionError", () => {
  it("treats restricted-document and refusal errors as permanent", () => {
    expect(classifyExtractionError(new RestrictedDocumentError("d", "c"))).toEqual({ code: "restricted_not_allowed", retryable: false });
    expect(classifyExtractionError(new ModelRefusalError())).toEqual({ code: "model_refused", retryable: false });
  });

  it("treats everything else as transient with a code that carries no provider text", () => {
    const result = classifyExtractionError(new Error("provider said: secret document text"));
    expect(result).toEqual({ code: "extraction_failed", retryable: true });
    expect(classifyExtractionError("string")).toEqual({ code: "extraction_failed", retryable: true });
  });
});
