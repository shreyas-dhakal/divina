# Email Consent promises

## marketing-consent-expiry
- promise: Marketing consent expires after 180 days
- value: marketing_consent_days = 180
- scope: channel = marketing
- source: Synthetic Messaging Policy §5.1
- severity: review
- owner: marketing
- anchors:
  - symbols: applyMarketingConsentDays
  - keys: marketing_consent_days
  - literals: 180 near marketing|policy in src/marketing/**
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true

## unsubscribe-deadline
- promise: Unsubscribe requests take effect within 24 hours
- value: unsubscribe_processing_hours = 24
- scope: channel = marketing
- source: Synthetic Messaging Policy §5.2
- severity: review
- owner: marketing
- anchors:
  - files: src/marketing/secondary-policy.yml
  - keys: unsubscribe_processing_hours
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true
