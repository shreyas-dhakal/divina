# Auth Sso promises

## sso-session-duration
- promise: Enterprise SSO sessions last up to 480 minutes
- value: sso_session_minutes = 480
- scope: plan = enterprise
- source: Synthetic Identity Addendum §2.1
- severity: review
- owner: identity
- anchors:
  - symbols: applySsoSessionMinutes
  - keys: sso_session_minutes
  - literals: 480 near sso|policy in src/identity/**
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true

## sso-retry-budget
- promise: An interrupted SSO authentication may be retried four times
- value: sso_auth_retry_limit = 4
- scope: plan = enterprise
- source: Synthetic Identity Addendum §2.2
- severity: review
- owner: identity
- anchors:
  - files: src/identity/secondary-policy.yml
  - keys: sso_auth_retry_limit
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true
