import type { SourceDocument } from "../src/types.js";

export const doc = (over: Partial<SourceDocument> = {}): SourceDocument => ({
  id: "d1",
  kind: "terms",
  title: "Acme Terms",
  sensitivity: "public",
  text: "# Terms\n\n## 4. Refunds\n\n4.2 Annual plans may be refunded within 30 days of purchase.\n\n4.3 Monthly plans are not refundable.\n",
  ...over,
});

export const cand = (over: Record<string, unknown> = {}) => ({
  quote: "Annual plans may be refunded within 30 days of purchase.",
  promise: "Annual plans refundable within 30 days",
  value: [{ key: "refund_window_days", value: "30" }],
  scope: [{ key: "plan", value: "annual" }],
  severity: "block",
  confidence: 0.9,
  rationale: "r",
  ...over,
});
