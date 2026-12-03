# Detector accuracy benchmark

8 synthetic repositories · 144 diffs · 288 promise/diff pairs

| Scope | TP | FP | FN | TN | Precision | Recall | False-alarm rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Overall (all pairs) | 72 | 24 | 8 | 184 | 75.00% | 90.00% | 11.54% |
| Overall (thresholded pairs) | 72 | 0 | 0 | 184 | 100.00% | 100.00% | 0.00% |

**Threshold gate passed** · minimum precision 99.00% · minimum recall 99.00%
**All-pairs gate passed** · minimum precision 74.00% · minimum recall 89.00% · maximum false-alarm rate 12.50%

32 marked pairs excluded from the gate · 0 now correct · 0 mismatches in thresholded pairs

Overall scores pool counts across all promise/diff pairs in the selected set. False-alarm rate is FP / (FP + TN).

## Per-promise scores (all pairs)

| Scope | TP | FP | FN | TN | Precision | Recall | False-alarm rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| auth-sso/sso-session-duration | 7 | 2 | 1 | 8 | 77.78% | 87.50% | 20.00% |
| auth-sso/sso-retry-budget | 2 | 1 | 0 | 15 | 66.67% | 100.00% | 6.25% |
| billing-refunds/annual-refund-window | 7 | 2 | 1 | 8 | 77.78% | 87.50% | 20.00% |
| billing-refunds/refund-settlement | 2 | 1 | 0 | 15 | 66.67% | 100.00% | 6.25% |
| data-retention/event-retention-window | 6 | 2 | 1 | 9 | 75.00% | 85.71% | 18.18% |
| data-retention/backup-expiry | 3 | 1 | 0 | 14 | 75.00% | 100.00% | 6.67% |
| email-consent/marketing-consent-expiry | 6 | 2 | 1 | 9 | 75.00% | 85.71% | 18.18% |
| email-consent/unsubscribe-deadline | 3 | 1 | 0 | 14 | 75.00% | 100.00% | 6.67% |
| feature-flags/preview-rollout-cap | 7 | 2 | 1 | 8 | 77.78% | 87.50% | 20.00% |
| feature-flags/preview-grace-period | 2 | 1 | 0 | 15 | 66.67% | 100.00% | 6.25% |
| pricing-tiers/starter-seat-price | 7 | 2 | 1 | 8 | 77.78% | 87.50% | 20.00% |
| pricing-tiers/starter-seat-cap | 2 | 1 | 0 | 15 | 66.67% | 100.00% | 6.25% |
| rate-limits/workspace-rate-limit | 7 | 2 | 1 | 8 | 77.78% | 87.50% | 20.00% |
| rate-limits/burst-allowance | 2 | 1 | 0 | 15 | 66.67% | 100.00% | 6.25% |
| sla-uptime/monthly-uptime-target | 6 | 2 | 1 | 9 | 75.00% | 85.71% | 18.18% |
| sla-uptime/status-update-interval | 3 | 1 | 0 | 14 | 75.00% | 100.00% | 6.67% |

## Misses and false alarms (all pairs)

- **Miss · auth-sso/sso-session-duration** · [change-enforcement-body.diff](corpus/auth-sso/change-enforcement-body.diff) ([known-gap](FINDINGS.md#unchanged-symbol-context)). Change the eligibility predicate inside the policy handler while leaving its signature and constants unchanged.
  - Expected change in <code>src/identity/policy.ts</code> · <code>  return token.isSigned &amp;&amp; withinSession;</code>
  - Configured anchors · <code>{"symbols":["applySsoSessionMinutes"],"keys":["sso_session_minutes"],"literals":["480 near sso|policy in src/identity/**"],"ignore":["**/*.test.ts","**/fixtures/**"],"confirmed":true}</code>
- **False alarm · auth-sso/sso-session-duration** · [literal-near-collision.diff](corpus/auth-sso/literal-near-collision.diff) ([known-gap](FINDINGS.md#literal-substring-collisions)). Resize a UI illustration. Its identifier contains the domain word and its old width matches the promised value.
  - literal <code>480 near sso|policy in src/identity/**</code> in <code>src/identity/illustration.ts</code> · <code>const ssoIconWidth = 480;</code>
- **False alarm · auth-sso/sso-session-duration** · [comments-only.diff](corpus/auth-sso/comments-only.diff) ([known-gap](FINDINGS.md#comments-as-code)). Correct prose in a code comment quoting the production key and value.
  - key <code>sso_session_minutes</code> in <code>src/identity/policy.ts</code> · <code>// sso_session_minutes: 480 used by the policy loader.</code>
  - key <code>sso_session_minutes</code> in <code>src/identity/policy.ts</code> · <code>// sso_session_minutes: 480 used by the polciy loader.</code>
  - literal <code>480 near sso|policy in src/identity/**</code> in <code>src/identity/policy.ts</code> · <code>// sso_session_minutes: 480 used by the policy loader.</code>
  - literal <code>480 near sso|policy in src/identity/**</code> in <code>src/identity/policy.ts</code> · <code>// sso_session_minutes: 480 used by the polciy loader.</code>
- **False alarm · auth-sso/sso-retry-budget** · [secondary-file-metadata.diff](corpus/auth-sso/secondary-file-metadata.diff) ([known-gap](FINDINGS.md#whole-file-anchors)). Change the YAML editor modeline in the dedicated secondary policy file.
  - file <code>src/identity/secondary-policy.yml</code> in <code>src/identity/secondary-policy.yml</code> · file-path match
  - Removed from <code>src/identity/secondary-policy.yml</code> · <code># vim: set ts=2:</code>
  - Added to <code>src/identity/secondary-policy.yml</code> · <code># vim: set ts=4:</code>
- **Miss · billing-refunds/annual-refund-window** · [change-enforcement-body.diff](corpus/billing-refunds/change-enforcement-body.diff) ([known-gap](FINDINGS.md#unchanged-symbol-context)). Change the eligibility predicate inside the policy handler while leaving its signature and constants unchanged.
  - Expected change in <code>src/billing/policy.ts</code> · <code>  return purchase.hasReceipt &amp;&amp; withinWindow;</code>
  - Configured anchors · <code>{"symbols":["applyRefundWindowDays"],"keys":["refund_window_days"],"literals":["30 near refund|policy in src/billing/**"],"ignore":["**/*.test.ts","**/fixtures/**"],"confirmed":true}</code>
- **False alarm · billing-refunds/annual-refund-window** · [literal-near-collision.diff](corpus/billing-refunds/literal-near-collision.diff) ([known-gap](FINDINGS.md#literal-substring-collisions)). Resize a UI illustration. Its identifier contains the domain word and its old width matches the promised value.
  - literal <code>30 near refund|policy in src/billing/**</code> in <code>src/billing/illustration.ts</code> · <code>const refundIconWidth = 30;</code>
- **False alarm · billing-refunds/annual-refund-window** · [comments-only.diff](corpus/billing-refunds/comments-only.diff) ([known-gap](FINDINGS.md#comments-as-code)). Correct prose in a code comment quoting the production key and value.
  - key <code>refund_window_days</code> in <code>src/billing/policy.ts</code> · <code>// refund_window_days: 30 used by the policy loader.</code>
  - key <code>refund_window_days</code> in <code>src/billing/policy.ts</code> · <code>// refund_window_days: 30 used by the polciy loader.</code>
  - literal <code>30 near refund|policy in src/billing/**</code> in <code>src/billing/policy.ts</code> · <code>// refund_window_days: 30 used by the policy loader.</code>
  - literal <code>30 near refund|policy in src/billing/**</code> in <code>src/billing/policy.ts</code> · <code>// refund_window_days: 30 used by the polciy loader.</code>
- **False alarm · billing-refunds/refund-settlement** · [secondary-file-metadata.diff](corpus/billing-refunds/secondary-file-metadata.diff) ([known-gap](FINDINGS.md#whole-file-anchors)). Change the YAML editor modeline in the dedicated secondary policy file.
  - file <code>src/billing/secondary-policy.yml</code> in <code>src/billing/secondary-policy.yml</code> · file-path match
  - Removed from <code>src/billing/secondary-policy.yml</code> · <code># vim: set ts=2:</code>
  - Added to <code>src/billing/secondary-policy.yml</code> · <code># vim: set ts=4:</code>
- **Miss · data-retention/event-retention-window** · [change-enforcement-body.diff](corpus/data-retention/change-enforcement-body.diff) ([known-gap](FINDINGS.md#unchanged-symbol-context)). Change the eligibility predicate inside the policy handler while leaving its signature and constants unchanged.
  - Expected change in <code>src/retention/policy.ts</code> · <code>  return event.isExpired &amp;&amp; eligibleForPurge &amp;&amp; !event.hasExports;</code>
  - Configured anchors · <code>{"symbols":["applyEventRetentionDays"],"keys":["event_retention_days"],"literals":["90 near retention|policy in src/retention/**"],"ignore":["**/*.test.ts","**/fixtures/**"],"confirmed":true}</code>
- **False alarm · data-retention/event-retention-window** · [literal-near-collision.diff](corpus/data-retention/literal-near-collision.diff) ([known-gap](FINDINGS.md#literal-substring-collisions)). Resize a UI illustration. Its identifier contains the domain word and its old width matches the promised value.
  - literal <code>90 near retention|policy in src/retention/**</code> in <code>src/retention/illustration.ts</code> · <code>const retentionIconWidth = 90;</code>
- **False alarm · data-retention/event-retention-window** · [comments-only.diff](corpus/data-retention/comments-only.diff) ([known-gap](FINDINGS.md#comments-as-code)). Correct prose in a code comment quoting the production key and value.
  - key <code>event_retention_days</code> in <code>src/retention/policy.ts</code> · <code>// event_retention_days: 90 used by the policy loader.</code>
  - key <code>event_retention_days</code> in <code>src/retention/policy.ts</code> · <code>// event_retention_days: 90 used by the polciy loader.</code>
  - literal <code>90 near retention|policy in src/retention/**</code> in <code>src/retention/policy.ts</code> · <code>// event_retention_days: 90 used by the policy loader.</code>
  - literal <code>90 near retention|policy in src/retention/**</code> in <code>src/retention/policy.ts</code> · <code>// event_retention_days: 90 used by the polciy loader.</code>
- **False alarm · data-retention/backup-expiry** · [secondary-file-metadata.diff](corpus/data-retention/secondary-file-metadata.diff) ([known-gap](FINDINGS.md#whole-file-anchors)). Change the YAML editor modeline in the dedicated secondary policy file.
  - file <code>src/retention/secondary-policy.yml</code> in <code>src/retention/secondary-policy.yml</code> · file-path match
  - Removed from <code>src/retention/secondary-policy.yml</code> · <code># vim: set ts=2:</code>
  - Added to <code>src/retention/secondary-policy.yml</code> · <code># vim: set ts=4:</code>
- **Miss · email-consent/marketing-consent-expiry** · [change-enforcement-body.diff](corpus/email-consent/change-enforcement-body.diff) ([known-gap](FINDINGS.md#unchanged-symbol-context)). Change the eligibility predicate inside the policy handler while leaving its signature and constants unchanged.
  - Expected change in <code>src/marketing/policy.ts</code> · <code>  return contact.hasEmail &amp;&amp; consentIsCurrent;</code>
  - Configured anchors · <code>{"symbols":["applyMarketingConsentDays"],"keys":["marketing_consent_days"],"literals":["180 near marketing|policy in src/marketing/**"],"ignore":["**/*.test.ts","**/fixtures/**"],"confirmed":true}</code>
- **False alarm · email-consent/marketing-consent-expiry** · [literal-near-collision.diff](corpus/email-consent/literal-near-collision.diff) ([known-gap](FINDINGS.md#literal-substring-collisions)). Resize a UI illustration. Its identifier contains the domain word and its old width matches the promised value.
  - literal <code>180 near marketing|policy in src/marketing/**</code> in <code>src/marketing/illustration.ts</code> · <code>const marketingIconWidth = 180;</code>
- **False alarm · email-consent/marketing-consent-expiry** · [comments-only.diff](corpus/email-consent/comments-only.diff) ([known-gap](FINDINGS.md#comments-as-code)). Correct prose in a code comment quoting the production key and value.
  - key <code>marketing_consent_days</code> in <code>src/marketing/policy.ts</code> · <code>// marketing_consent_days: 180 used by the policy loader.</code>
  - key <code>marketing_consent_days</code> in <code>src/marketing/policy.ts</code> · <code>// marketing_consent_days: 180 used by the polciy loader.</code>
  - literal <code>180 near marketing|policy in src/marketing/**</code> in <code>src/marketing/policy.ts</code> · <code>// marketing_consent_days: 180 used by the policy loader.</code>
  - literal <code>180 near marketing|policy in src/marketing/**</code> in <code>src/marketing/policy.ts</code> · <code>// marketing_consent_days: 180 used by the polciy loader.</code>
- **False alarm · email-consent/unsubscribe-deadline** · [secondary-file-metadata.diff](corpus/email-consent/secondary-file-metadata.diff) ([known-gap](FINDINGS.md#whole-file-anchors)). Change the YAML editor modeline in the dedicated secondary policy file.
  - file <code>src/marketing/secondary-policy.yml</code> in <code>src/marketing/secondary-policy.yml</code> · file-path match
  - Removed from <code>src/marketing/secondary-policy.yml</code> · <code># vim: set ts=2:</code>
  - Added to <code>src/marketing/secondary-policy.yml</code> · <code># vim: set ts=4:</code>
- **Miss · feature-flags/preview-rollout-cap** · [change-enforcement-body.diff](corpus/feature-flags/change-enforcement-body.diff) ([known-gap](FINDINGS.md#unchanged-symbol-context)). Change the eligibility predicate inside the policy handler while leaving its signature and constants unchanged.
  - Expected change in <code>src/flags/policy.ts</code> · <code>  return account.hasAccess &amp;&amp; underRolloutCap;</code>
  - Configured anchors · <code>{"symbols":["applyPreviewRolloutPercent"],"keys":["preview_rollout_percent"],"literals":["25 near preview|policy in src/flags/**"],"ignore":["**/*.test.ts","**/fixtures/**"],"confirmed":true}</code>
- **False alarm · feature-flags/preview-rollout-cap** · [literal-near-collision.diff](corpus/feature-flags/literal-near-collision.diff) ([known-gap](FINDINGS.md#literal-substring-collisions)). Resize a UI illustration. Its identifier contains the domain word and its old width matches the promised value.
  - literal <code>25 near preview|policy in src/flags/**</code> in <code>src/flags/illustration.ts</code> · <code>const previewIconWidth = 25;</code>
- **False alarm · feature-flags/preview-rollout-cap** · [comments-only.diff](corpus/feature-flags/comments-only.diff) ([known-gap](FINDINGS.md#comments-as-code)). Correct prose in a code comment quoting the production key and value.
  - key <code>preview_rollout_percent</code> in <code>src/flags/policy.ts</code> · <code>// preview_rollout_percent: 25 used by the policy loader.</code>
  - key <code>preview_rollout_percent</code> in <code>src/flags/policy.ts</code> · <code>// preview_rollout_percent: 25 used by the polciy loader.</code>
  - literal <code>25 near preview|policy in src/flags/**</code> in <code>src/flags/policy.ts</code> · <code>// preview_rollout_percent: 25 used by the policy loader.</code>
  - literal <code>25 near preview|policy in src/flags/**</code> in <code>src/flags/policy.ts</code> · <code>// preview_rollout_percent: 25 used by the polciy loader.</code>
- **False alarm · feature-flags/preview-grace-period** · [secondary-file-metadata.diff](corpus/feature-flags/secondary-file-metadata.diff) ([known-gap](FINDINGS.md#whole-file-anchors)). Change the YAML editor modeline in the dedicated secondary policy file.
  - file <code>src/flags/secondary-policy.yml</code> in <code>src/flags/secondary-policy.yml</code> · file-path match
  - Removed from <code>src/flags/secondary-policy.yml</code> · <code># vim: set ts=2:</code>
  - Added to <code>src/flags/secondary-policy.yml</code> · <code># vim: set ts=4:</code>
- **Miss · pricing-tiers/starter-seat-price** · [change-enforcement-body.diff](corpus/pricing-tiers/change-enforcement-body.diff) ([known-gap](FINDINGS.md#unchanged-symbol-context)). Change the eligibility predicate inside the policy handler while leaving its signature and constants unchanged.
  - Expected change in <code>src/pricing/policy.ts</code> · <code>  return customer.isNew &amp;&amp; usesPublishedPrice;</code>
  - Configured anchors · <code>{"symbols":["applyStarterSeatPriceCents"],"keys":["starter_seat_price_cents"],"literals":["1200 near starter|policy in src/pricing/**"],"ignore":["**/*.test.ts","**/fixtures/**"],"confirmed":true}</code>
- **False alarm · pricing-tiers/starter-seat-price** · [literal-near-collision.diff](corpus/pricing-tiers/literal-near-collision.diff) ([known-gap](FINDINGS.md#literal-substring-collisions)). Resize a UI illustration. Its identifier contains the domain word and its old width matches the promised value.
  - literal <code>1200 near starter|policy in src/pricing/**</code> in <code>src/pricing/illustration.ts</code> · <code>const starterIconWidth = 1200;</code>
- **False alarm · pricing-tiers/starter-seat-price** · [comments-only.diff](corpus/pricing-tiers/comments-only.diff) ([known-gap](FINDINGS.md#comments-as-code)). Correct prose in a code comment quoting the production key and value.
  - key <code>starter_seat_price_cents</code> in <code>src/pricing/policy.ts</code> · <code>// starter_seat_price_cents: 1200 used by the policy loader.</code>
  - key <code>starter_seat_price_cents</code> in <code>src/pricing/policy.ts</code> · <code>// starter_seat_price_cents: 1200 used by the polciy loader.</code>
  - literal <code>1200 near starter|policy in src/pricing/**</code> in <code>src/pricing/policy.ts</code> · <code>// starter_seat_price_cents: 1200 used by the policy loader.</code>
  - literal <code>1200 near starter|policy in src/pricing/**</code> in <code>src/pricing/policy.ts</code> · <code>// starter_seat_price_cents: 1200 used by the polciy loader.</code>
- **False alarm · pricing-tiers/starter-seat-cap** · [secondary-file-metadata.diff](corpus/pricing-tiers/secondary-file-metadata.diff) ([known-gap](FINDINGS.md#whole-file-anchors)). Change the YAML editor modeline in the dedicated secondary policy file.
  - file <code>src/pricing/secondary-policy.yml</code> in <code>src/pricing/secondary-policy.yml</code> · file-path match
  - Removed from <code>src/pricing/secondary-policy.yml</code> · <code># vim: set ts=2:</code>
  - Added to <code>src/pricing/secondary-policy.yml</code> · <code># vim: set ts=4:</code>
- **Miss · rate-limits/workspace-rate-limit** · [change-enforcement-body.diff](corpus/rate-limits/change-enforcement-body.diff) ([known-gap](FINDINGS.md#unchanged-symbol-context)). Change the eligibility predicate inside the policy handler while leaving its signature and constants unchanged.
  - Expected change in <code>src/gateway/policy.ts</code> · <code>  return quota.isVerified &amp;&amp; withinQuota;</code>
  - Configured anchors · <code>{"symbols":["applyWorkspaceRequestsPerMinute"],"keys":["workspace_requests_per_minute"],"literals":["600 near workspace|policy in src/gateway/**"],"ignore":["**/*.test.ts","**/fixtures/**"],"confirmed":true}</code>
- **False alarm · rate-limits/workspace-rate-limit** · [literal-near-collision.diff](corpus/rate-limits/literal-near-collision.diff) ([known-gap](FINDINGS.md#literal-substring-collisions)). Resize a UI illustration. Its identifier contains the domain word and its old width matches the promised value.
  - literal <code>600 near workspace|policy in src/gateway/**</code> in <code>src/gateway/illustration.ts</code> · <code>const workspaceIconWidth = 600;</code>
- **False alarm · rate-limits/workspace-rate-limit** · [comments-only.diff](corpus/rate-limits/comments-only.diff) ([known-gap](FINDINGS.md#comments-as-code)). Correct prose in a code comment quoting the production key and value.
  - key <code>workspace_requests_per_minute</code> in <code>src/gateway/policy.ts</code> · <code>// workspace_requests_per_minute: 600 used by the policy loader.</code>
  - key <code>workspace_requests_per_minute</code> in <code>src/gateway/policy.ts</code> · <code>// workspace_requests_per_minute: 600 used by the polciy loader.</code>
  - literal <code>600 near workspace|policy in src/gateway/**</code> in <code>src/gateway/policy.ts</code> · <code>// workspace_requests_per_minute: 600 used by the policy loader.</code>
  - literal <code>600 near workspace|policy in src/gateway/**</code> in <code>src/gateway/policy.ts</code> · <code>// workspace_requests_per_minute: 600 used by the polciy loader.</code>
- **False alarm · rate-limits/burst-allowance** · [secondary-file-metadata.diff](corpus/rate-limits/secondary-file-metadata.diff) ([known-gap](FINDINGS.md#whole-file-anchors)). Change the YAML editor modeline in the dedicated secondary policy file.
  - file <code>src/gateway/secondary-policy.yml</code> in <code>src/gateway/secondary-policy.yml</code> · file-path match
  - Removed from <code>src/gateway/secondary-policy.yml</code> · <code># vim: set ts=2:</code>
  - Added to <code>src/gateway/secondary-policy.yml</code> · <code># vim: set ts=4:</code>
- **Miss · sla-uptime/monthly-uptime-target** · [change-enforcement-body.diff](corpus/sla-uptime/change-enforcement-body.diff) ([known-gap](FINDINGS.md#unchanged-symbol-context)). Change the eligibility predicate inside the policy handler while leaving its signature and constants unchanged.
  - Expected change in <code>src/availability/policy.ts</code> · <code>  return probe.origin === 'internal' &amp;&amp; meetsTarget;</code>
  - Configured anchors · <code>{"symbols":["applyUptimeTargetPercent"],"keys":["uptime_target_percent"],"literals":["99.9 near uptime|policy in src/availability/**"],"ignore":["**/*.test.ts","**/fixtures/**"],"confirmed":true}</code>
- **False alarm · sla-uptime/monthly-uptime-target** · [literal-near-collision.diff](corpus/sla-uptime/literal-near-collision.diff) ([known-gap](FINDINGS.md#literal-substring-collisions)). Resize a UI illustration. Its identifier contains the domain word and its old width matches the promised value.
  - literal <code>99.9 near uptime|policy in src/availability/**</code> in <code>src/availability/illustration.ts</code> · <code>const uptimeIconWidth = 99.9;</code>
- **False alarm · sla-uptime/monthly-uptime-target** · [comments-only.diff](corpus/sla-uptime/comments-only.diff) ([known-gap](FINDINGS.md#comments-as-code)). Correct prose in a code comment quoting the production key and value.
  - key <code>uptime_target_percent</code> in <code>src/availability/policy.ts</code> · <code>// uptime_target_percent: 99.9 used by the policy loader.</code>
  - key <code>uptime_target_percent</code> in <code>src/availability/policy.ts</code> · <code>// uptime_target_percent: 99.9 used by the polciy loader.</code>
  - literal <code>99.9 near uptime|policy in src/availability/**</code> in <code>src/availability/policy.ts</code> · <code>// uptime_target_percent: 99.9 used by the policy loader.</code>
  - literal <code>99.9 near uptime|policy in src/availability/**</code> in <code>src/availability/policy.ts</code> · <code>// uptime_target_percent: 99.9 used by the polciy loader.</code>
- **False alarm · sla-uptime/status-update-interval** · [secondary-file-metadata.diff](corpus/sla-uptime/secondary-file-metadata.diff) ([known-gap](FINDINGS.md#whole-file-anchors)). Change the YAML editor modeline in the dedicated secondary policy file.
  - file <code>src/availability/secondary-policy.yml</code> in <code>src/availability/secondary-policy.yml</code> · file-path match
  - Removed from <code>src/availability/secondary-policy.yml</code> · <code># vim: set ts=2:</code>
  - Added to <code>src/availability/secondary-policy.yml</code> · <code># vim: set ts=4:</code>

## Known gaps now correct

None.
