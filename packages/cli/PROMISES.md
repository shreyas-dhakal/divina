# Promises

What this software has promised customers and regulators. Divina checks code
changes against the promises below. Format: docs/promises-format.md in the
Divina repo.

<!--
Copy this block, remove the comment markers, and edit it.

## refund-window-annual
- promise: Annual plans can be refunded pro rata within 30 days
- value: refund_window_days = 30
- scope: plan = annual
- source: Terms of Service §4.2; Acme contract, clause 7.1
- severity: block
- owner: legal
- anchors:
  - files: src/billing/**
  - literals: 30 near refund|window
  - ignore: **/*.test.ts
-->
