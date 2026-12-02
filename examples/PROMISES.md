# Example promises

A sample `PROMISES.md` for a made-up B2B SaaS. Copy the shape, not the content. Format: [docs/promises-format.md](../docs/promises-format.md).

## refund-window-annual
- promise: Annual plans can be refunded pro rata within 30 days of purchase
- value: refund_window_days = 30
- scope: plan = annual
- source: Terms of Service §4.2; Acme contract, clause 7.1
- severity: block
- enforce: true
- owner: legal
- anchors:
  - files: src/billing/refunds/**
  - symbols: refundWindowDays
  - literals: 30 near refund|window in src/billing/**
  - ignore: **/*.test.ts, fixtures/**
  - confirmed: true

## uptime-sla
- promise: 99.9% monthly uptime for enterprise accounts, with service credits when missed
- value: uptime_percent = 99.9
- scope: plan = enterprise
- source: Enterprise MSA §9
- severity: block
- owner: platform
- anchors:
  - files: infra/slo/**, src/status/**
  - keys: SLA_UPTIME_TARGET

## log-retention
- promise: Customer audit logs are retained for 90 days, then deleted
- value: retention_days = 90
- source: Data Processing Addendum §3.4
- severity: block
- owner: security
- anchors:
  - keys: audit_log_retention_days
  - literals: 90 near retention|retain|ttl in src/**

## export-no-ads
- promise: Phone numbers collected for account security are never used for marketing
- source: Privacy policy §2, FTC consent order
- severity: block
- owner: legal
- anchors:
  - symbols: marketingAudience, adTargeting

## onboarding-call-acme
- promise: Acme was promised SSO at no extra charge on the annual plan
- scope: account = acme
- source: Sales call with Acme, 12 Nov
- severity: review
- owner: sales
- anchors:
  - files: src/auth/sso/**
