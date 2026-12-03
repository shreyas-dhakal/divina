# Detector accuracy benchmark

8 synthetic repositories · 144 diffs · 288 promise/diff pairs

| Scope | TP | FP | FN | TN | Precision | Recall | False-alarm rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Overall (all pairs) | 72 | 40 | 8 | 168 | 64.29% | 90.00% | 19.23% |
| Overall (thresholded pairs) | 72 | 0 | 0 | 168 | 100.00% | 100.00% | 0.00% |

**Threshold gate passed** · minimum precision 99.00% · minimum recall 99.00%

48 marked pairs excluded from the gate · 0 now correct · 0 mismatches in thresholded pairs

Overall scores pool counts across all promise/diff pairs in the selected set. False-alarm rate is FP / (FP + TN).

## Per-promise scores (all pairs)

| Scope | TP | FP | FN | TN | Precision | Recall | False-alarm rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| auth-sso/sso-session-duration | 7 | 3 | 1 | 7 | 70.00% | 87.50% | 30.00% |
| auth-sso/sso-retry-budget | 2 | 2 | 0 | 14 | 50.00% | 100.00% | 12.50% |
| billing-refunds/annual-refund-window | 7 | 3 | 1 | 7 | 70.00% | 87.50% | 30.00% |
| billing-refunds/refund-settlement | 2 | 2 | 0 | 14 | 50.00% | 100.00% | 12.50% |
| data-retention/event-retention-window | 6 | 3 | 1 | 8 | 66.67% | 85.71% | 27.27% |
| data-retention/backup-expiry | 3 | 2 | 0 | 13 | 60.00% | 100.00% | 13.33% |
| email-consent/marketing-consent-expiry | 6 | 3 | 1 | 8 | 66.67% | 85.71% | 27.27% |
| email-consent/unsubscribe-deadline | 3 | 2 | 0 | 13 | 60.00% | 100.00% | 13.33% |
| feature-flags/preview-rollout-cap | 7 | 3 | 1 | 7 | 70.00% | 87.50% | 30.00% |
| feature-flags/preview-grace-period | 2 | 2 | 0 | 14 | 50.00% | 100.00% | 12.50% |
| pricing-tiers/starter-seat-price | 7 | 3 | 1 | 7 | 70.00% | 87.50% | 30.00% |
| pricing-tiers/starter-seat-cap | 2 | 2 | 0 | 14 | 50.00% | 100.00% | 12.50% |
| rate-limits/workspace-rate-limit | 7 | 3 | 1 | 7 | 70.00% | 87.50% | 30.00% |
| rate-limits/burst-allowance | 2 | 2 | 0 | 14 | 50.00% | 100.00% | 12.50% |
| sla-uptime/monthly-uptime-target | 6 | 3 | 1 | 8 | 66.67% | 85.71% | 27.27% |
| sla-uptime/status-update-interval | 3 | 2 | 0 | 13 | 60.00% | 100.00% | 13.33% |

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
- **False alarm · auth-sso/sso-session-duration** · [format-only.diff](corpus/auth-sso/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>sso_session_minutes</code> in <code>src/identity/policy.yml</code> · <code>sso_session_minutes:    480</code>
  - key <code>sso_session_minutes</code> in <code>src/identity/policy.yml</code> · <code>sso_session_minutes: 480</code>
  - literal <code>480 near sso|policy in src/identity/**</code> in <code>src/identity/policy.yml</code> · <code>sso_session_minutes:    480</code>
  - literal <code>480 near sso|policy in src/identity/**</code> in <code>src/identity/policy.yml</code> · <code>sso_session_minutes: 480</code>
- **False alarm · auth-sso/sso-retry-budget** · [format-only.diff](corpus/auth-sso/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>sso_auth_retry_limit</code> in <code>src/identity/policy.yml</code> · <code>sso_auth_retry_limit:    4</code>
  - key <code>sso_auth_retry_limit</code> in <code>src/identity/policy.yml</code> · <code>sso_auth_retry_limit: 4</code>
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
- **False alarm · billing-refunds/annual-refund-window** · [format-only.diff](corpus/billing-refunds/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>refund_window_days</code> in <code>src/billing/policy.yml</code> · <code>refund_window_days:    30</code>
  - key <code>refund_window_days</code> in <code>src/billing/policy.yml</code> · <code>refund_window_days: 30</code>
  - literal <code>30 near refund|policy in src/billing/**</code> in <code>src/billing/policy.yml</code> · <code>refund_window_days:    30</code>
  - literal <code>30 near refund|policy in src/billing/**</code> in <code>src/billing/policy.yml</code> · <code>refund_window_days: 30</code>
- **False alarm · billing-refunds/refund-settlement** · [format-only.diff](corpus/billing-refunds/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>refund_settlement_days</code> in <code>src/billing/policy.yml</code> · <code>refund_settlement_days:    5</code>
  - key <code>refund_settlement_days</code> in <code>src/billing/policy.yml</code> · <code>refund_settlement_days: 5</code>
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
- **False alarm · data-retention/event-retention-window** · [format-only.diff](corpus/data-retention/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>event_retention_days</code> in <code>src/retention/policy.yml</code> · <code>event_retention_days:    90</code>
  - key <code>event_retention_days</code> in <code>src/retention/policy.yml</code> · <code>event_retention_days: 90</code>
  - literal <code>90 near retention|policy in src/retention/**</code> in <code>src/retention/policy.yml</code> · <code>event_retention_days:    90</code>
  - literal <code>90 near retention|policy in src/retention/**</code> in <code>src/retention/policy.yml</code> · <code>event_retention_days: 90</code>
- **False alarm · data-retention/backup-expiry** · [format-only.diff](corpus/data-retention/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>backup_expiry_days</code> in <code>src/retention/policy.yml</code> · <code>backup_expiry_days:    30</code>
  - key <code>backup_expiry_days</code> in <code>src/retention/policy.yml</code> · <code>backup_expiry_days: 30</code>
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
- **False alarm · email-consent/marketing-consent-expiry** · [format-only.diff](corpus/email-consent/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>marketing_consent_days</code> in <code>src/marketing/policy.yml</code> · <code>marketing_consent_days:    180</code>
  - key <code>marketing_consent_days</code> in <code>src/marketing/policy.yml</code> · <code>marketing_consent_days: 180</code>
  - literal <code>180 near marketing|policy in src/marketing/**</code> in <code>src/marketing/policy.yml</code> · <code>marketing_consent_days:    180</code>
  - literal <code>180 near marketing|policy in src/marketing/**</code> in <code>src/marketing/policy.yml</code> · <code>marketing_consent_days: 180</code>
- **False alarm · email-consent/unsubscribe-deadline** · [format-only.diff](corpus/email-consent/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>unsubscribe_processing_hours</code> in <code>src/marketing/policy.yml</code> · <code>unsubscribe_processing_hours:    24</code>
  - key <code>unsubscribe_processing_hours</code> in <code>src/marketing/policy.yml</code> · <code>unsubscribe_processing_hours: 24</code>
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
- **False alarm · feature-flags/preview-rollout-cap** · [format-only.diff](corpus/feature-flags/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>preview_rollout_percent</code> in <code>src/flags/policy.yml</code> · <code>preview_rollout_percent:    25</code>
  - key <code>preview_rollout_percent</code> in <code>src/flags/policy.yml</code> · <code>preview_rollout_percent: 25</code>
  - literal <code>25 near preview|policy in src/flags/**</code> in <code>src/flags/policy.yml</code> · <code>preview_rollout_percent:    25</code>
  - literal <code>25 near preview|policy in src/flags/**</code> in <code>src/flags/policy.yml</code> · <code>preview_rollout_percent: 25</code>
- **False alarm · feature-flags/preview-grace-period** · [format-only.diff](corpus/feature-flags/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>preview_grace_days</code> in <code>src/flags/policy.yml</code> · <code>preview_grace_days:    7</code>
  - key <code>preview_grace_days</code> in <code>src/flags/policy.yml</code> · <code>preview_grace_days: 7</code>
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
- **False alarm · pricing-tiers/starter-seat-price** · [format-only.diff](corpus/pricing-tiers/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>starter_seat_price_cents</code> in <code>src/pricing/policy.yml</code> · <code>starter_seat_price_cents:    1200</code>
  - key <code>starter_seat_price_cents</code> in <code>src/pricing/policy.yml</code> · <code>starter_seat_price_cents: 1200</code>
  - literal <code>1200 near starter|policy in src/pricing/**</code> in <code>src/pricing/policy.yml</code> · <code>starter_seat_price_cents:    1200</code>
  - literal <code>1200 near starter|policy in src/pricing/**</code> in <code>src/pricing/policy.yml</code> · <code>starter_seat_price_cents: 1200</code>
- **False alarm · pricing-tiers/starter-seat-cap** · [format-only.diff](corpus/pricing-tiers/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>starter_max_seats</code> in <code>src/pricing/policy.yml</code> · <code>starter_max_seats:    10</code>
  - key <code>starter_max_seats</code> in <code>src/pricing/policy.yml</code> · <code>starter_max_seats: 10</code>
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
- **False alarm · rate-limits/workspace-rate-limit** · [format-only.diff](corpus/rate-limits/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>workspace_requests_per_minute</code> in <code>src/gateway/policy.yml</code> · <code>workspace_requests_per_minute:    600</code>
  - key <code>workspace_requests_per_minute</code> in <code>src/gateway/policy.yml</code> · <code>workspace_requests_per_minute: 600</code>
  - literal <code>600 near workspace|policy in src/gateway/**</code> in <code>src/gateway/policy.yml</code> · <code>workspace_requests_per_minute:    600</code>
  - literal <code>600 near workspace|policy in src/gateway/**</code> in <code>src/gateway/policy.yml</code> · <code>workspace_requests_per_minute: 600</code>
- **False alarm · rate-limits/burst-allowance** · [format-only.diff](corpus/rate-limits/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>workspace_burst_requests</code> in <code>src/gateway/policy.yml</code> · <code>workspace_burst_requests:    120</code>
  - key <code>workspace_burst_requests</code> in <code>src/gateway/policy.yml</code> · <code>workspace_burst_requests: 120</code>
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
- **False alarm · sla-uptime/monthly-uptime-target** · [format-only.diff](corpus/sla-uptime/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>uptime_target_percent</code> in <code>src/availability/policy.yml</code> · <code>uptime_target_percent:    99.9</code>
  - key <code>uptime_target_percent</code> in <code>src/availability/policy.yml</code> · <code>uptime_target_percent: 99.9</code>
  - literal <code>99.9 near uptime|policy in src/availability/**</code> in <code>src/availability/policy.yml</code> · <code>uptime_target_percent:    99.9</code>
  - literal <code>99.9 near uptime|policy in src/availability/**</code> in <code>src/availability/policy.yml</code> · <code>uptime_target_percent: 99.9</code>
- **False alarm · sla-uptime/status-update-interval** · [format-only.diff](corpus/sla-uptime/format-only.diff) ([known-gap](FINDINGS.md#format-only-changes)). Apply spacing changes to a YAML mapping while preserving both values.
  - key <code>status_update_minutes</code> in <code>src/availability/policy.yml</code> · <code>status_update_minutes:    15</code>
  - key <code>status_update_minutes</code> in <code>src/availability/policy.yml</code> · <code>status_update_minutes: 15</code>
- **False alarm · sla-uptime/status-update-interval** · [secondary-file-metadata.diff](corpus/sla-uptime/secondary-file-metadata.diff) ([known-gap](FINDINGS.md#whole-file-anchors)). Change the YAML editor modeline in the dedicated secondary policy file.
  - file <code>src/availability/secondary-policy.yml</code> in <code>src/availability/secondary-policy.yml</code> · file-path match
  - Removed from <code>src/availability/secondary-policy.yml</code> · <code># vim: set ts=2:</code>
  - Added to <code>src/availability/secondary-policy.yml</code> · <code># vim: set ts=4:</code>

## Known gaps now correct

None.
