# Billing Refunds promises

## annual-refund-window
- promise: Annual purchases remain eligible for pro rata refunds for 30 days
- value: refund_window_days = 30
- scope: plan = annual
- source: Synthetic Billing Terms §4.1
- severity: review
- owner: billing
- anchors:
  - symbols: applyRefundWindowDays
  - keys: refund_window_days
  - literals: 30 near refund|policy in src/billing/**
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true

## refund-settlement
- promise: Approved refunds are settled within five business days
- value: refund_settlement_days = 5
- scope: plan = annual
- source: Synthetic Billing Terms §4.2
- severity: review
- owner: billing
- anchors:
  - files: src/billing/secondary-policy.yml
  - keys: refund_settlement_days
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true
